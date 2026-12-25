import { projectSessionFixture } from '../../shared/test/session-process';
import { renderWithQueryClient } from '../../shared/test/renderWithQueryClient';
import { projectSessionProcess } from '@keeco/session/process-projection';
import { ConversationAssembler } from '@keeco/interaction-view/conversation';
import { createApplicationUI } from '../plugins/runtime';
import { UISurfaceProvider } from '@keeco/shared/pluginUI/index';
/**
 * 统一 Session — SessionTimeline natural alternation (US10; UX §5).
 *
 * What is asserted: the timeline renders the ONE store's semantic items in
 * order (user text from the admission excerpt, agent summary, call row,
 * question card); live preview fragments stream as their own bubble while
 * the committed item has not landed; the draft route shows the empty state
 * without inventing history.
 *
 * 2026-10-01 G3: delivery manifests render one stable row with honest
 * per-target receipts (partial stays partial — a missing receipt is never
 * bulk-failed), and resource notices distinguish supersedes relations from
 * plain links/unlinks.
 */

import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { act, cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { MemoryRouter, Route, Routes, useLocation, useNavigate } from 'react-router-dom';
import SessionTimeline from './SessionTimeline';
import { SessionConversationPane } from './SessionConversationPane';
import { SessionStatusRow } from './SessionStatusRow';
import { SessionAccessProvider, remoteSessionLink, useRemoteSession } from './SessionAccess';
import { externalAgentNames } from '@keeco/contracts';
import { externalAgentProfile } from '../../shared/assets/logos/coding-agents';
import { initialSessionViewState, sessionViewReducer } from './sessionReducer';
import type { SessionModelRetry } from '@keeco/contracts';
import type { SessionDetail, SessionItemView } from './types';
import type { ApprovalRequest } from '../../shared/pluginUI/permissionControl';
import * as sessionApi from './sessionApi';
import { FileOpenProvider } from '@keeco/shared/pluginUI/fileNavigation';
import { AuthContext, type AuthContextValue } from '@keeco/shared/auth/AuthContext';
import * as nativeTransport from '../../shared/api/mobileNativeTransport';
import {
  OfficePreviewProvider,
  useOfficePreview
} from '@keeco/plugins/documents/client/OfficePreview';

afterEach(() => {
  cleanup();
  sessionStorage.clear();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

const detail: SessionDetail = {
  session: {
    id: 's1',
    title: '会话',
    lifecycle: 'open',
    revision: 1,
    controlRevision: 0,
    policyRevision: 1,
    stopEpoch: 0,
    mainRunId: null,
    createdAt: '2026-09-29T00:00:00Z',
    updatedAt: '2026-09-29T00:00:00Z'
  },
  role: 'owner',
  liveRun: null,
  inputs: [],
  eventHead: 3
};

const item = (
  itemId: string,
  kind: SessionItemView['kind'],
  payload: unknown
): SessionItemView => ({
  itemId,
  sessionId: 's1',
  kind,
  parentItemId: null,
  revision: 1,
  throughCursor: 'cur-1',
  audience: 'members',
  payload,
  get process() {
    return projectSessionProcess(this);
  }
});

function stateWith(items: SessionItemView[], overrides: Partial<SessionDetail> = {}) {
  return sessionViewReducer(initialSessionViewState, {
    type: 'detailLoaded',
    detail: { ...detail, ...overrides },
    items: projectSessionFixture(items)
  });
}

it('shows a resumed stream as plain text until the missing prefix is recovered', async () => {
  const props = { draft: false, onSurfaceApplied: vi.fn() };
  const state = stateWith([item('question', 'user_message', { text: '开始' })], {
    liveRun: { runId: 'r1' }
  });
  const preview = { runId: 'r1', attemptId: 'attempt', streamEpoch: 'epoch' };
  const chunks = { 1: '重新', 2: '连接 [链接](https://example.org/)' };
  const view = render(
    <SessionTimeline
      {...props}
      state={{ ...state, previews: { reply: { ...preview, chunks: { 1: chunks[1] } } } }}
    />
  );
  expect(screen.queryByText('实时预览不完整。')).toBeNull();
  view.rerender(
    <SessionTimeline {...props} state={{ ...state, previews: { reply: { ...preview, chunks } } }} />
  );
  expect(screen.getByText('…重新连接 [链接](https://example.org/)')).toBeTruthy();
  expect(screen.queryByRole('link', { name: '链接' })).toBeNull();
  expect(screen.getByText('实时预览不完整。')).toBeTruthy();
  view.rerender(
    <SessionTimeline
      {...props}
      state={{ ...state, previews: { reply: { ...preview, chunks: { 0: '已经', ...chunks } } } }}
    />
  );
  expect(await screen.findByText(/已经重新连接/)).toBeTruthy();
  expect(screen.queryByText(/…重新连接/)).toBeNull();
  expect(screen.queryByText('实时预览不完整。')).toBeNull();
});

it.each(['local', 'lan', 'cloud'])(
  'places verified authors and device sources inside user bubbles (%s)',
  (access) => {
    const remote = access !== 'local';
    const cloud = access === 'cloud';
    const target = {
      sessionId: '01900000-0000-7000-8000-000000000001',
      deviceId: '01900000-0000-7000-8000-000000000002',
      pairingId: '01900000-0000-7000-8000-000000000003',
      grantId: '01900000-0000-7000-8000-000000000004'
    };
    const auth: AuthContextValue = {
      user: { id: 'me', name: '小陈', email: '', deviceId: 'phone', roles: [] },
      status: 'authenticated',
      login: vi.fn(),
      activateLogin: vi.fn(),
      completeExternalLogin: vi.fn(),
      refreshUser: vi.fn(),
      logout: vi.fn()
    };
    const messages = [
      item('input:one', 'user_message', {
        text: '手机发送',
        inputSeq: 1,
        discussionAuthor: { id: 'me', name: '小陈' },
        senderDevice: { id: cloud ? 'cloud-device' : 'phone', label: '我的手机' }
      }),
      item('input:two', 'user_message', {
        text: '复核完成',
        inputSeq: 2,
        discussionAuthor: { id: 'editor', name: '小林' },
        discussionRelation: { kind: 'review', inputId: 'one' },
        senderDevice: { id: target.deviceId, label: '工作电脑' }
      }),
      {
        ...item('input:three', 'user_message', { text: '历史记录', inputSeq: 3 }),
        requestedExecution: { runId: 'run-3', actorId: 'host-97dbdb1b' }
      }
    ].map((message) => ({ ...message, sessionId: target.sessionId }));
    const timeline = (
      <SessionTimeline
        draft={false}
        onSurfaceApplied={vi.fn()}
        state={stateWith(messages, {
          session: {
            ...detail.session,
            id: target.sessionId,
            ...(cloud && {
              remoteAccess: {
                deviceId: target.deviceId,
                viewerDeviceId: 'cloud-device',
                actions: ['read']
              }
            })
          }
        })}
      />
    );
    const view = render(
      <AuthContext.Provider value={auth}>
        <MemoryRouter
          initialEntries={[remote ? remoteSessionLink(target) : '/session/' + target.sessionId]}
        >
          <Routes>
            <Route
              path="/session/:sessionId"
              element={<SessionAccessProvider>{timeline}</SessionAccessProvider>}
            />
          </Routes>
        </MemoryRouter>
      </AuthContext.Provider>
    );
    const bubble = (text: string) =>
      screen.getByText(text).closest<HTMLElement>('.sess-message-bubble')!;
    expect(within(bubble('手机发送')).getByText('小陈')).toBeTruthy();
    expect(bubble('手机发送').closest('[data-peer]')).toBeNull();
    expect(screen.queryByText('来自我的手机')).toBeNull();
    expect(within(bubble('复核完成')).getByText('小林')).toBeTruthy();
    expect(within(bubble('复核完成')).getByText('来自工作电脑')).toBeTruthy();
    expect(
      within(bubble('复核完成'))
        .getByRole('link', { name: '受托核对的原发言' })
        .getAttribute('href')
    ).toContain('highlightItem=input%3Aone');
    expect(bubble('复核完成').closest('[data-peer="true"]')).toBeTruthy();
    expect(bubble('历史记录').textContent).toBe((remote ? '' : '成员') + '历史记录');
    expect(view.container.textContent).not.toContain('97dbdb1b');
  }
);

function renderStatusRow(
  scrollHint: React.ReactNode,
  runningTurn: React.ComponentProps<typeof SessionStatusRow>['runningTurn']
) {
  return (
    <SessionStatusRow
      scrollHint={scrollHint}
      runningTurn={runningTurn}
      plan={null}
      members={[]}
      tasks={[]}
      onOpenMember={vi.fn()}
      onOpenTasks={vi.fn()}
    />
  );
}

it('shows task preparation inline and keeps the running clock above the composer', async () => {
  const message = item('u', 'user_message', { text: '你好', inputId: 'input', inputSeq: 1 });
  const model = item('model', 'call', {
    runId: 'r1',
    inputSeq: 1,
    tool: 'model.generate',
    status: 'running'
  });
  const props = {
    draft: false,
    onSurfaceApplied: vi.fn(),
    tail: renderStatusRow
  };
  const accepted = stateWith([message], {
    inputs: [
      {
        id: 'input',
        inputSeq: 1,
        kind: 'advance',
        status: 'accepted',
        targetRunId: null,
        claim: null,
        blockedReason: null,
        createdAt: '2026-09-29T00:00:00Z'
      }
    ]
  });
  const view = render(<SessionTimeline {...props} state={accepted} />);
  const expectProgress = (label?: string) => {
    expect(screen.getAllByText('你好')).toHaveLength(1);
    const reply = screen.getByRole('article', { name: 'KeeCo 的回复' });
    expect(within(reply).queryByRole('status')?.textContent).toBe(label);
    if (!label) expect(reply.querySelector('.sess-live')).toBeNull();
    expect(reply.querySelector('.sess-live-dot, .sess-live-elapsed')).toBeNull();
    const statusRow = screen.getByRole('group', { name: '会话状态' });
    expect(statusRow.parentElement?.className).toBe('sess-scroll-tail');
    expect(within(statusRow).getByRole('status').textContent).toBe('运行中');
    expect(statusRow.querySelector('.sess-status-run .sess-live-elapsed')).toBeTruthy();
    expect(view.container.querySelectorAll('.sess-live-elapsed')).toHaveLength(1);
  };
  expectProgress('准备开始任务');
  view.rerender(
    <SessionTimeline {...props} state={stateWith([message], { liveRun: { id: 'r1' } })} />
  );
  expectProgress();
  let thinking = stateWith([message, model], { liveRun: { id: 'r1' } });
  view.rerender(<SessionTimeline {...props} state={thinking} />);
  expectProgress();
  const signal = (modelThinking: boolean, chunkIndex: number) => {
    thinking = sessionViewReducer(thinking, {
      type: 'envelope',
      envelope: {
        kind: 'preview',
        frame: {
          sessionId: 's1',
          runId: 'r1',
          itemId: 'model-thinking:r1:attempt',
          anchorItemId: 'model',
          attemptId: 'attempt',
          streamEpoch: 'attempt',
          chunkIndex,
          modelThinking,
          delta: ''
        }
      }
    });
    view.rerender(<SessionTimeline {...props} state={thinking} />);
  };
  signal(true, 0);
  expectProgress('正在思考');
  expect(screen.queryByRole('button', { name: '思考' })).toBeNull();
  signal(false, 1);
  signal(true, 0);
  expectProgress();
  signal(true, 2);
  const summary = {
    ...thinking,
    previews: {
      ...thinking.previews,
      reply: {
        runId: 'r1',
        anchorItemId: 'model',
        attemptId: 'attempt',
        streamEpoch: 'epoch',
        chunks: { 0: '先回应问候。' },
        chunkKinds: { 0: 'reasoning_summary' as const }
      }
    }
  };
  view.rerender(<SessionTimeline {...props} state={summary} />);
  expect(screen.getByRole('button', { name: '思考' }).textContent).toContain('先回应问候。');
  expectProgress();
  view.rerender(<SessionTimeline {...props} state={summary} presentation="assistant" />);
  expect(screen.queryByRole('button', { name: '思考' })).toBeNull();
  expectProgress();
  view.rerender(
    <SessionTimeline
      {...props}
      state={{
        ...summary,
        previews: {
          reply: {
            ...summary.previews.reply,
            chunks: { 0: '先回应问候。', 1: '很高兴见到你。' },
            chunkKinds: { 0: 'reasoning_summary', 1: 'text' }
          }
        }
      }}
    />
  );
  expectProgress();
  expect(await screen.findByText('很高兴见到你。')).toBeTruthy();
  view.rerender(
    <SessionTimeline
      {...props}
      state={stateWith([
        message,
        item('reply', 'agent_message', {
          runId: 'r1',
          inputSeq: 1,
          text: '很高兴见到你。',
          phase: 'final_answer'
        }),
        item('settled', 'notice', {
          runId: 'r1',
          inputSeq: 1,
          lastEventType: 'run.settled',
          status: 'succeeded'
        })
      ])}
    />
  );
  expect(screen.getAllByText('很高兴见到你。')).toHaveLength(1);
  expect(view.container.querySelector('.sess-live')).toBeNull();
  expect(view.container.querySelector('.sess-status-run')).toBeNull();
});

it('keeps reply actions in the toolbar and only links a visible request for that run', () => {
  const source = {
    ...item('input:brief', 'user_message', { inputSeq: 1, excerpt: '核对签收日期' }),
    requestedExecution: { runId: 'run-a', actorId: 'editor-id' }
  };
  const unrelated = {
    ...item('input:other', 'user_message', { inputSeq: 2, excerpt: '核对数量' }),
    requestedExecution: { runId: 'run-b', actorId: 'other-id' }
  };
  const answer = {
    ...item('message:run-a:proof', 'agent_message', {
      runId: 'run-a',
      callId: 'proof',
      answeringInputSeq: 1,
      status: 'succeeded',
      phase: 'final_answer',
      text: '原收条的签收日期为空。',
      lastEventType: 'agent.message.committed'
    }),
    contribution: {
      runId: 'run-a',
      agentId: 'proofreader',
      revisionId: 'published-version',
      name: '校稿助手'
    }
  };
  const props = { draft: false, onSurfaceApplied: vi.fn() };
  const view = render(
    <SessionTimeline {...props} state={stateWith([source, answer, unrelated])} />
  );
  const actions = within(screen.getByRole('group', { name: '回复操作' }));
  expect(actions.getByRole('button', { name: '复制答复链接' })).toBeTruthy();
  expect(screen.queryByText('查看答复来源')).toBeNull();
  expect(screen.queryByText('published-version')).toBeNull();
  expect(screen.getByText('核对签收日期').closest('[data-item-id="input:brief"]')).toBeTruthy();
  expect(view.container.querySelector('[title="editor-id"]')).toBeNull();
  expect(actions.getByRole('link', { name: '查看原始请求' }).getAttribute('href')).toContain(
    'highlightItem=input%3Abrief'
  );
  view.rerender(
    <SessionTimeline
      {...props}
      state={stateWith([answer, unrelated])}
      hasOlder
      onLoadOlder={async () => undefined}
    />
  );
  expect(screen.getByRole('button', { name: '复制答复链接' })).toBeTruthy();
  expect(screen.queryByRole('link', { name: '查看原始请求' })).toBeNull();
  expect(screen.queryByText('查看答复来源')).toBeNull();
  expect(screen.queryByText('从更早的会话记录查找请求')).toBeNull();
});

it('reopens a copied reply link with its paired device grant and reply selected', async () => {
  const target = {
    sessionId: '01900000-0000-7000-8000-000000000001',
    deviceId: '01900000-0000-7000-8000-000000000002',
    pairingId: '01900000-0000-7000-8000-000000000003',
    grantId: '01900000-0000-7000-8000-000000000004'
  };
  const answer = {
    ...item('message:run-a:proof', 'agent_message', {
      runId: 'run-a',
      callId: 'proof',
      status: 'succeeded',
      text: '核对已完成。',
      lastEventType: 'agent.message.committed'
    }),
    sessionId: target.sessionId,
    contribution: { runId: 'run-a', agentId: 'proofreader', revisionId: 'v1', name: '校稿助手' }
  };
  const writeText = vi.fn<(text: string) => Promise<void>>().mockResolvedValue(undefined);
  vi.stubGlobal('navigator', { clipboard: { writeText } });
  const at = (url: string, child: React.ReactNode) => (
    <MemoryRouter initialEntries={[url]}>
      <Routes>
        <Route
          path="/session/:sessionId"
          element={<SessionAccessProvider>{child}</SessionAccessProvider>}
        />
      </Routes>
    </MemoryRouter>
  );
  const remoteView = render(
    at(
      remoteSessionLink(target),
      <SessionTimeline
        draft={false}
        onSurfaceApplied={vi.fn()}
        state={stateWith([answer], { session: { ...detail.session, id: target.sessionId } })}
      />
    )
  );
  await act(async () => fireEvent.click(screen.getByRole('button', { name: '复制答复链接' })));
  expect(writeText).toHaveBeenCalledTimes(1);
  const permalink = new URL(writeText.mock.calls[0]![0]);
  remoteView.unmount();

  function ReopenedReply() {
    const remote = useRemoteSession();
    const params = new URLSearchParams(useLocation().search);
    return <output>{JSON.stringify({ remote, item: params.get('highlightItem') })}</output>;
  }
  render(at(permalink.pathname + permalink.search, <ReopenedReply />));
  expect(JSON.parse(screen.getByRole('status').textContent!)).toEqual({
    remote: target,
    item: answer.itemId
  });
});

function mockQuestionRects(entries: unknown[]) {
  vi.spyOn(screen.getByLabelText('会话时间线'), 'getBoundingClientRect').mockReturnValue({
    top: 0,
    bottom: 600,
    height: 600
  } as DOMRect);
  for (const entry of entries as { target: Element; boundingClientRect: { bottom: number } }[]) {
    const bottom = entry.boundingClientRect.bottom;
    vi.spyOn(entry.target, 'getBoundingClientRect').mockReturnValue({
      top: bottom - 80,
      bottom,
      height: 80
    } as DOMRect);
  }
}

describe('SessionTimeline', () => {
  it('shows one read status until the conversation has content', () => {
    const props = { draft: false, onSurfaceApplied: vi.fn() };
    const view = render(<SessionTimeline {...props} state={initialSessionViewState} />);
    const timeline = screen.getByLabelText('会话时间线');
    expect(within(timeline).getByRole('status').getAttribute('aria-busy')).toBe('true');
    expect(screen.queryByText('还没有消息')).toBeNull();
    view.rerender(<SessionTimeline {...props} state={stateWith([])} />);
    expect(within(timeline).queryByRole('status')).toBeNull();
    expect(within(timeline).getByText('还没有消息')).toBeTruthy();
  });

  it.each([
    { desktop: true, remote: false, canBrowse: true },
    { desktop: false, remote: false, canBrowse: false },
    { desktop: true, remote: true, canBrowse: false }
  ])(
    'offers local browsing for a blocked search on its own desktop ($desktop, $remote)',
    ({ desktop, remote, canBrowse }) => {
      if (desktop)
        vi.stubGlobal('keecoHost', {
          version: 1,
          getStatus: vi.fn(),
          onStatus: vi.fn(),
          localFiles: { choose: vi.fn() }
        });
      const target = {
        sessionId: '01900000-0000-7000-8000-000000000001',
        deviceId: '01900000-0000-7000-8000-000000000002',
        pairingId: '01900000-0000-7000-8000-000000000003',
        grantId: '01900000-0000-7000-8000-000000000004'
      };
      const items = [
        item('call:search', 'call', {
          runId: 'r1',
          tool: 'local.paths.search',
          status: 'failed',
          toolDisplay: { operation: '查找本机路径', provider: '会话与消息' },
          detail: JSON.stringify({ reason: 'application_call_declaration_required' })
        }),
        item('run:r1', 'notice', {
          runId: 'r1',
          status: 'failed',
          lastEventType: 'run.settled',
          failure: {
            code: 'bridge_settled_failed',
            message: 'decision_blocked:repeated_authorization_denial'
          }
        })
      ];
      const auth: AuthContextValue = {
        status: 'authenticated',
        user: { kind: 'local-owner', id: 'owner', name: 'Owner', email: '', roles: [] },
        login: vi.fn(),
        activateLogin: vi.fn(),
        completeExternalLogin: vi.fn(),
        refreshUser: vi.fn(),
        logout: vi.fn()
      };
      render(
        <AuthContext.Provider value={auth}>
          <MemoryRouter
            initialEntries={[remote ? remoteSessionLink(target) : '/session/' + target.sessionId]}
          >
            <Routes>
              <Route
                path="/session/:sessionId"
                element={
                  <SessionAccessProvider>
                    <SessionTimeline
                      draft={false}
                      onSurfaceApplied={vi.fn()}
                      state={stateWith(items)}
                    />
                  </SessionAccessProvider>
                }
              />
            </Routes>
          </MemoryRouter>
        </AuthContext.Provider>
      );
      const feedback = screen.getByText('问题详情').closest('.sess-failure') as HTMLElement;
      expect(within(feedback).getByRole('status').textContent).toBe(
        'KeeCo 未能确认这次查找的权限，我还没查到文件的位置。'
      );
      const browse = within(feedback).queryByRole('link', { name: '浏览本机文件' });
      expect(browse?.getAttribute('href')).toBe(canBrowse ? '/files?section=local' : undefined);
    }
  );
  it.each([false, true])('keeps the last tool error scoped to its run (steered: %s)', (steered) => {
    const busy = (message: string) => ({
      error: JSON.stringify({ code: 'resource_busy', message, recovery: 'retry' })
    });
    render(
      <SessionTimeline
        draft={false}
        onSurfaceApplied={vi.fn()}
        state={stateWith([
          item('call:tabs', 'call', {
            runId: 'r1',
            tool: 'browser.tabs',
            status: 'failed',
            title: '管理标签页',
            receipt: busy('no active lease on the resource')
          }),
          ...(steered
            ? [
                item('steer', 'user_message', { text: '继续处理', inputSeq: 2 }),
                item('follow-up', 'call', {
                  runId: 'r1',
                  tool: 'browser.tabs',
                  status: 'succeeded'
                })
              ]
            : []),
          item('run:r1', 'notice', {
            runId: 'r1',
            status: 'failed',
            lastEventType: 'run.settled',
            failure: {
              code: 'bridge_settled_failed',
              message: 'decision_blocked:tool_recovery_exhausted'
            }
          }),
          item('call:other', 'call', {
            runId: 'r2',
            tool: 'browser.act',
            status: 'failed',
            receipt: busy(
              'a human controller holds this resource; agent input resumes after handback'
            )
          })
        ])}
      />
    );
    const card = screen.getByText('操作重试已停止').closest('.sess-failure') as HTMLElement;
    expect(card.textContent).toContain('当前标签页的连接已失效。请重新连接该标签页后继续。');
    expect(card.textContent).not.toContain('浏览器正在由人工控制');
    expect(card.textContent).not.toContain('请查看最后一条错误');
  });

  it.each([
    ['provider_timeout', '模型服务响应超时', true],
    ['provider_rate_limited', '模型服务限流', true],
    ['provider_quota_exceeded', '模型服务额度不足', false]
  ])('shows one final model status after automatic retries for %s', (code, reason, inCapsule) => {
    render(
      <SessionTimeline
        draft={false}
        onSurfaceApplied={vi.fn()}
        state={stateWith([
          item('run:retry', 'notice', {
            runId: 'retry',
            status: 'failed',
            lastEventType: 'run.settled',
            failure: {
              code,
              retryCount: 10
            }
          })
        ])}
      />
    );
    const error = screen.getByRole('status');
    expect(error.classList.contains('sess-model-error')).toBe(true);
    expect(error.querySelector('svg')).not.toBeNull();
    expect(error.textContent).toBe(reason);
    expect(error.classList.contains('sess-model-status')).toBe(inCapsule);
    expect(screen.queryByText(/正在重试|已自动重试/)).toBeNull();
  });

  it('renders the accepted application version and selected functions without looking up current installations', () => {
    const fetch = vi.fn();
    vi.stubGlobal('fetch', fetch);
    const id = (suffix: number) => `01900000-0000-7000-8000-${String(suffix).padStart(12, '0')}`;
    const applications = [
      {
        appId: id(1),
        installationId: id(2),
        versionId: id(3),
        revisionId: id(4),
        name: '文件',
        version: '1.0.0',
        capabilities: [
          { id: id(5), title: '查看文件' },
          { id: id(6), title: '读取内容' }
        ]
      }
    ];
    const props = { draft: false, onSurfaceApplied: vi.fn() };
    const snapshot = stateWith([
      item('input:one', 'user_message', {
        inputSeq: 1,
        excerpt: '查看项目资料',
        applications
      })
    ]);
    const view = render(<SessionTimeline {...props} state={snapshot} />);
    const summary = screen.getByText('本轮应用 · 文件');
    expect(
      summary.compareDocumentPosition(screen.getByText('查看项目资料')) &
        Node.DOCUMENT_POSITION_FOLLOWING
    ).toBeTruthy();
    expect(summary.closest('details')?.open).toBe(false);
    fireEvent.click(summary);
    expect(screen.getByText('发送时选择的功能，实际调用见过程记录。')).toBeTruthy();
    expect(screen.getByText(/版本 1.0.0/)).toBeTruthy();
    const functions = screen.getByRole('list', { name: '文件的所选功能' });
    expect(within(functions).getByText('查看文件')).toBeTruthy();
    expect(within(functions).getByText('读取内容')).toBeTruthy();
    expect(screen.queryByRole('link', { name: '查看应用' })).toBeNull();
    view.rerender(<SessionTimeline {...props} state={structuredClone(snapshot)} />);
    expect(screen.getByText(/版本 1.0.0/)).toBeTruthy();
    expect(fetch).not.toHaveBeenCalled();
  });

  it('shows a file update on the affected input when reopening a conversation', () => {
    const snapshot = stateWith([
      item('input:first', 'user_message', { inputSeq: 1, excerpt: '读项目文件' }),
      item('input:second', 'user_message', {
        inputSeq: 2,
        excerpt: '继续改稿',
        sourceRevisionChanged: true
      }),
      item('input:third', 'user_message', { inputSeq: 3, excerpt: '总结改动' })
    ]);
    render(<SessionTimeline draft={false} onSurfaceApplied={vi.fn()} state={snapshot} />);
    const notice = screen.getByText('项目文件已更新，本轮将按最新版本继续。');
    expect(notice.closest('[role]')?.getAttribute('role')).toBe('status');
    expect(notice.closest('[data-item-id]')?.getAttribute('data-item-id')).toBe('input:second');
  });

  it('says on the message that unverifiable earlier material was not used', () => {
    const state = stateWith([
      item('input:work', 'user_message', { excerpt: '继续', inputSeq: 1, historyWithheld: true })
    ]);
    render(<SessionTimeline draft={false} onSurfaceApplied={vi.fn()} state={state} />);
    expect(
      screen
        .getByText(/较早的部分资料已无法核验/)
        .closest('[role]')
        ?.getAttribute('role')
    ).toBe('status');
  });

  it('shows the changed collaboration input version on the original message', () => {
    const state = stateWith([
      item('input:work', 'user_message', {
        excerpt: '写报告',
        inputSeq: 1,
        collaborationSourcesChanged: true,
        collaborationSourceRevisions: [{ kind: 'office-document', from: 2, to: 3 }]
      })
    ]);
    render(<SessionTimeline draft={false} onSurfaceApplied={vi.fn()} state={state} />);
    expect(screen.getByRole('status').textContent).toContain('Office 文档 v2 → v3');
  });

  it('renders only the bound plugin operations from a saved input', async () => {
    vi.stubGlobal('fetch', vi.fn().mockRejectedValue(new Error('Attachment unavailable')));
    const snapshot = stateWith([
      item('input:one', 'user_message', {
        inputSeq: 1,
        excerpt: '@REPORT 查看报告',
        plugins: [{ name: 'Report', version: '1.0', operations: ['read'] }],
        attachmentVersionIds: ['report-attachment']
      })
    ]);
    render(<SessionTimeline draft={false} onSurfaceApplied={vi.fn()} state={snapshot} />);
    const reference = screen.getByRole('button', { name: '插件：Report' });
    const body = screen.getByText('@REPORT 查看报告');
    const attachments = screen.getByLabelText('消息附件');
    expect(reference.closest('.sess-message-bubble')).toBeNull();
    expect(
      reference.compareDocumentPosition(attachments) & Node.DOCUMENT_POSITION_FOLLOWING
    ).toBeTruthy();
    expect(
      attachments.compareDocumentPosition(body) & Node.DOCUMENT_POSITION_FOLLOWING
    ).toBeTruthy();
    fireEvent.click(reference);
    fireEvent.click(await screen.findByRole('button', { name: '查看详情' }));
    expect(screen.getByRole('dialog', { name: '插件详情' })).toBeTruthy();
    expect(screen.queryByRole('button', { name: '移除引用' })).toBeNull();
    expect(screen.getByText('read')).toBeTruthy();
    expect(screen.queryByText('write')).toBeNull();
  });

  it('places the sealed plugin logo above the unchanged message when no mention was typed', () => {
    const snapshot = stateWith([
      item('input:plugins', 'user_message', {
        excerpt: '发给 a@Reports.example',
        plugins: [
          {
            name: 'Reports',
            version: '1',
            operations: [],
            product: {
              sourceNamespace: 'bundle',
              packageKey: 'reports',
              icon: '/assets/reports.svg'
            }
          }
        ]
      })
    ]);
    render(<SessionTimeline draft={false} onSurfaceApplied={vi.fn()} state={snapshot} />);
    const chip = screen.getByRole('button', { name: '插件：Reports' });
    expect(chip.querySelector('img')?.getAttribute('src')).toBe('/assets/reports.svg');
    expect(chip.closest('.sess-message-bubble')).toBeNull();
    expect(
      chip.compareDocumentPosition(screen.getByText('发给 a@Reports.example')) &
        Node.DOCUMENT_POSITION_FOLLOWING
    ).toBeTruthy();
  });

  it('fits all plugin references and their overflow button in two rows above the original text', async () => {
    const measure = HTMLElement.prototype.getBoundingClientRect;
    const rect = vi
      .spyOn(HTMLElement.prototype, 'getBoundingClientRect')
      .mockImplementation(function (this: HTMLElement) {
        if (this.classList.contains('session-message-plugin-probe')) return new DOMRect(0, 0, 190);
        if (this.parentElement?.classList.contains('session-message-plugin-probe')) {
          return new DOMRect(
            0,
            0,
            this.classList.contains('session-message-plugin-more') ? 34 : 88
          );
        }
        return measure.call(this);
      });
    const names = ['知识订阅', 'Office', '待办', 'LinkeeMem', '日程', '项目'];
    try {
      render(
        <SessionTimeline
          draft={false}
          onSurfaceApplied={vi.fn()}
          state={stateWith([
            item('input:plugins', 'user_message', {
              excerpt: '用 @Office 整理简报',
              plugins: names.map((name) => ({ name, version: '1', operations: ['read'] }))
            })
          ])}
        />
      );
      const strip = within(screen.getByRole('group', { name: '本轮插件' }));
      expect(strip.getAllByRole('button').map((button) => button.textContent)).toEqual([
        '知识订阅',
        'Office',
        '待办',
        '+3'
      ]);
      expect(
        screen.getByRole('button', { name: '插件：Office' }).closest('.sess-message-bubble')
      ).toBeNull();
      expect(screen.getByText('用 @Office 整理简报').closest('.sess-message-bubble')).toBeTruthy();
      const more = strip.getByRole('button', { name: '查看全部 6 个本轮插件' });
      fireEvent.click(more);
      const list = await screen.findByRole('dialog', { name: '本轮插件' });
      expect(
        within(list)
          .getAllByRole('listitem')
          .map((row) => row.textContent)
      ).toEqual(names);
      fireEvent.click(within(list).getByRole('button', { name: '项目' }));
      const details = await screen.findByRole('dialog', { name: '插件详情' });
      expect(within(details).getByText('read')).toBeTruthy();
      expect(within(details).queryByRole('button', { name: '移除引用' })).toBeNull();
    } finally {
      rect.mockRestore();
    }
  });

  it('does not invent application history for messages without a snapshot and explains unreadable records', () => {
    const props = { draft: false, onSurfaceApplied: vi.fn() };
    const view = render(
      <SessionTimeline
        {...props}
        state={stateWith([item('input:one', 'user_message', { excerpt: '普通消息' })])}
      />
    );
    expect(screen.queryByText(/本轮应用/)).toBeNull();
    view.rerender(
      <SessionTimeline
        {...props}
        state={stateWith([
          item('input:one', 'user_message', {
            excerpt: '普通消息',
            applications: [{ name: '伪造' }]
          })
        ])}
      />
    );
    expect(screen.getByText('应用记录无法读取，请刷新会话重试。')).toBeTruthy();
    expect(screen.queryByText('伪造')).toBeNull();
  });

  it.each([
    { code: 'task_blocked', executionFault: false },
    { code: 'bridge_settled_failed', executionFault: false },
    { code: 'bridge_settled_failed', executionFault: true }
  ])(
    'keeps a saved task report separate from execution errors ($code, fault=$executionFault)',
    ({ code, executionFault }) => {
      const summary = '已保留大纲，但文件生成受阻。';
      render(
        <SessionTimeline
          draft={false}
          onSurfaceApplied={vi.fn()}
          state={stateWith([
            item('message:r1:tool:finish', 'agent_message', {
              runId: 'r1',
              callId: 'tool:finish',
              phase: 'final_answer',
              text: summary
            }),
            item('native-call:r1:tool:finish', 'call', {
              runId: 'r1',
              callId: 'tool:finish',
              tool: 'agent.finish',
              status: 'succeeded',
              detail: JSON.stringify({
                output: JSON.stringify({
                  isError: false,
                  concludesTurn: true,
                  value: { status: 'blocked', summary }
                })
              })
            }),
            item('run:r1', 'notice', {
              runId: 'r1',
              lastEventType: 'run.settled',
              status: 'failed',
              failure: {
                code,
                message: executionFault ? 'provider_authentication_failed' : summary
              }
            })
          ])}
        />
      );
      expect(screen.queryByText('任务未完成')).toBeNull();
      expect(screen.queryByText('这次回复未完成')).toBeNull();
      if (executionFault) {
        expect(screen.getByRole('status').textContent).toBe('模型服务认证失败');
      } else {
        expect(screen.queryByRole('status')).toBeNull();
        expect(screen.queryByText('执行遇到问题')).toBeNull();
      }
      expect(screen.getByText(summary)).toBeTruthy();
    }
  );
  it('shows a recorded task blocker when the separate reply is unavailable', () => {
    const message = '需要先选择招聘网站标签。';
    render(
      <SessionTimeline
        draft={false}
        onSurfaceApplied={vi.fn()}
        state={stateWith([
          item('run:r1', 'notice', {
            runId: 'r1',
            lastEventType: 'run.settled',
            status: 'failed',
            failure: { code: 'task_blocked', message }
          })
        ])}
      />
    );
    expect(screen.getByText(message)).toBeTruthy();
    expect(screen.queryByRole('status')).toBeNull();
    expect(screen.queryByText('执行遇到问题')).toBeNull();
  });
  it('keeps narration visible when the matching tool adds a saved page title', () => {
    const records = [
      item('narration', 'agent_message', {
        runId: 'r1',
        callId: 'm1',
        status: 'succeeded',
        text: '继续生成退款流程页'
      }),
      item('saved-page', 'call', {
        runId: 'r1',
        sourceModelCallId: 'm1',
        tool: 'office.generatepage',
        status: 'succeeded',
        detail: JSON.stringify({
          output: JSON.stringify({
            isError: false,
            value: {
              metadata: {
                generatedPage: 2,
                generation: { pages: [{}, { status: 'completed', title: '退款须由专员确认' }] }
              }
            }
          })
        })
      }),
      item('update', 'agent_message', {
        runId: 'r1',
        callId: 'm2',
        status: 'succeeded',
        text: '还需要确认退款权限'
      })
    ];
    render(<SessionTimeline draft={false} onSurfaceApplied={vi.fn()} state={stateWith(records)} />);
    const narration = screen.getByText('继续生成退款流程页').closest('details');
    expect(narration?.open).toBe(true);
    expect(narration?.querySelector('summary')?.textContent).toBe('第 2 页 · 退款须由专员确认');
    expect(screen.getByText('还需要确认退款权限').closest('details')).toBeNull();
  });

  it('keeps repeated model traces out of the process through execution and reload', () => {
    const traces = ['cancelled', 'succeeded', 'running'].map((status, index) =>
      item(`model:${index}`, 'call', {
        runId: 'r1',
        callId: `m${index}`,
        tool: 'model.generate',
        kind: 'model',
        status,
        modelName: 'DeepSeek-Flash-1017',
        receipt: { usage: { promptTokens: 1000, completionTokens: 100 } }
      })
    );
    const items = [
      traces[0]!,
      traces[1]!,
      item('read', 'call', {
        runId: 'r1',
        tool: 'files.read',
        sourceModelCallId: 'm1',
        status: 'succeeded'
      }),
      traces[2]!
    ];
    const active = stateWith(items, {
      session: { ...detail.session, mainRunId: 'r1' },
      liveRun: { id: 'r1' }
    });
    const before = JSON.stringify(active);
    const props = { draft: false, onSurfaceApplied: vi.fn() };
    const view = render(<SessionTimeline {...props} state={active} />);
    const assertProcess = () => {
      const process = screen.getByRole('region', { name: '处理过程' });
      expect(process.querySelector('[data-process-item-id="read"]')).toBeTruthy();
      expect(process.textContent).not.toMatch(/主模型|子任务模型|执行关系|已返回用量|tokens/);
      for (const trace of traces)
        expect(process.querySelector(`[data-process-item-id="${trace.itemId}"]`)).toBeNull();
    };
    assertProcess();
    expect(JSON.stringify(active)).toBe(before);
    const settled = stateWith([
      ...items.slice(0, -1),
      item('model:2', 'call', { ...(traces[2]!.payload as object), status: 'succeeded' }),
      item('reply', 'agent_message', { runId: 'r1', text: '已读完资料。' }),
      item('run:r1', 'notice', {
        runId: 'r1',
        status: 'succeeded',
        lastEventType: 'run.settled',
        modelMessageProjection: true
      })
    ]);
    view.rerender(<SessionTimeline {...props} state={settled} />);
    assertProcess();
    expect(screen.getByText('已读完资料。')).toBeTruthy();
    view.unmount();
    render(<SessionTimeline {...props} state={JSON.parse(JSON.stringify(settled))} />);
    for (const turn of document.querySelectorAll<HTMLButtonElement>(
      '[data-turn-process][aria-expanded="false"]'
    ))
      fireEvent.click(turn);
    expect(screen.getByRole('button', { name: '已读取，已完成' })).toBeTruthy();
    assertProcess();
    expect(Object.keys(settled.items)).toEqual(
      expect.arrayContaining(traces.map((row) => row.itemId))
    );
  });

  it('shows the applied route once before other task steps and preserves its details on reload', () => {
    const start = '2026-09-29T00:00:00Z';
    const later = '2026-09-29T00:00:01Z';
    const task = item('input:route', 'user_message', {
      inputSeq: 1,
      runId: 'r1',
      excerpt: '读取资料',
      timelineAt: start
    });
    const route = item('model-route:route', 'notice', {
      runId: 'r1',
      sourceInputSeq: 1,
      status: 'succeeded',
      title: '自动选用',
      lastEventType: 'model.routing.applied',
      modelRoute: {
        defaultModel: 'Default chat',
        selectedModel: 'Candidate chat',
        reason: 'priority'
      },
      timelineAt: start
    });
    const read = item('read', 'call', {
      runId: 'r1',
      sourceInputSeq: 1,
      tool: 'files.read',
      status: 'succeeded',
      timelineAt: later
    });
    const props = { draft: false, onSurfaceApplied: vi.fn() };
    const active = stateWith([task, read, route], {
      session: { ...detail.session, mainRunId: 'r1' },
      liveRun: { id: 'r1' }
    });
    const view = render(<SessionTimeline {...props} state={active} />);
    const summary = () =>
      within(screen.getByRole('region', { name: '处理过程' })).getByText(
        'Candidate chat · 自动选用'
      );
    const readRow = () => document.querySelector('[data-process-item-id="read"]')!;
    expect(
      summary().compareDocumentPosition(readRow()) & Node.DOCUMENT_POSITION_FOLLOWING
    ).toBeTruthy();
    expect(summary().closest('details')?.open).toBe(false);
    fireEvent.click(summary());
    expect(summary().closest('details')?.open).toBe(true);
    expect(screen.getByText('默认模型').nextElementSibling?.textContent).toBe('Default chat');
    expect(screen.getByText('选用原因').nextElementSibling?.textContent).toBe('按候选顺序');

    view.unmount();
    const settled = stateWith([
      task,
      read,
      item('reply', 'agent_message', {
        runId: 'r1',
        sourceInputSeq: 1,
        text: '已读完资料。',
        timelineAt: later
      }),
      item('run:r1', 'notice', {
        runId: 'r1',
        status: 'succeeded',
        lastEventType: 'run.settled',
        timelineAt: later
      }),
      route
    ]);
    render(<SessionTimeline {...props} state={JSON.parse(JSON.stringify(settled))} />);
    expect(screen.getAllByText('Candidate chat · 自动选用')).toHaveLength(1);
    expect(
      summary().compareDocumentPosition(screen.getByText('已读完资料。')) &
        Node.DOCUMENT_POSITION_FOLLOWING
    ).toBeTruthy();
  });

  it('keeps answer receipts before resumed work through streaming, settlement, folding and reload', async () => {
    const base = [
      item('ask', 'call', {
        runId: 'original',
        answeringInputSeq: 1,
        tool: 'session.question',
        status: 'succeeded'
      }),
      item('question:q', 'question', {
        askedByRun: 'original',
        question: '侧重哪个方向？',
        status: 'answered',
        answer: '技术全景'
      }),
      item('input:answer', 'user_message', {
        origin: 'question-answer',
        inputSeq: 2,
        responseMode: 'continue',
        continuationRunId: 'original'
      }),
      item('model', 'call', {
        runId: 'continued',
        answeringInputSeq: 2,
        tool: 'model.generate',
        status: 'running'
      })
    ];
    const props = { draft: false, onSurfaceApplied: vi.fn() };
    const active = stateWith(base, {
      session: { ...detail.session, mainRunId: 'continued' },
      liveRun: { id: 'continued' }
    });
    active.previews = {
      resumed: {
        runId: 'continued',
        anchorItemId: 'model',
        attemptId: 'a',
        streamEpoch: 'epoch',
        chunks: { 0: '接下来读取资料。' }
      }
    };
    const view = render(<SessionTimeline {...props} state={active} />);
    const receipt = screen.getByLabelText('问题与回答');
    const afterReceipt = (node: Element) =>
      expect(receipt.compareDocumentPosition(node) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    afterReceipt(await screen.findByText('接下来读取资料。'));
    const settled = stateWith([
      ...base.slice(0, 3),
      item('resumed', 'agent_message', {
        runId: 'continued',
        answeringInputSeq: 2,
        text: '接下来读取资料。',
        phase: 'commentary'
      }),
      item('done', 'agent_message', {
        runId: 'continued',
        answeringInputSeq: 2,
        text: '已完成演示文稿。',
        phase: 'final_answer'
      }),
      item('run:continued', 'notice', {
        runId: 'continued',
        lastEventType: 'run.settled',
        status: 'succeeded'
      })
    ]);
    view.rerender(<SessionTimeline {...props} state={settled} />);
    expect(screen.getByLabelText('问题与回答')).toBe(receipt);
    afterReceipt(screen.getByText('接下来读取资料。'));
    afterReceipt(screen.getByText('已完成演示文稿。'));
    // This continued exchange still includes an unfinished predecessor. Keep it open.
    expect(screen.queryByRole('button', { name: /处理过程/ })).toBeNull();
    expect(screen.getByLabelText('问题与回答')).toBe(receipt);
    expect(screen.getByText('接下来读取资料。')).toBeTruthy();
    afterReceipt(screen.getByText('已完成演示文稿。'));
    view.unmount();
    for (const presentation of ['full', 'assistant'] as const) {
      const reloaded = render(
        <SessionTimeline
          {...props}
          presentation={presentation}
          state={JSON.parse(JSON.stringify(settled))}
        />
      );
      expect(screen.getAllByLabelText('问题与回答')).toHaveLength(1);
      expect(
        screen
          .getByLabelText('问题与回答')
          .compareDocumentPosition(screen.getByText('已完成演示文稿。')) &
          Node.DOCUMENT_POSITION_FOLLOWING
      ).toBeTruthy();
      reloaded.unmount();
    }
  });
  it('preserves step nodes and order through reasoning, prose, tool failure and settlement', async () => {
    const options = { session: { ...detail.session, mainRunId: 'r1' }, liveRun: { id: 'r1' } };
    const model = item('model', 'call', { runId: 'r1', tool: 'model.generate', status: 'running' });
    const initial = stateWith([model], options);
    initial.previews = {
      message: {
        runId: 'r1',
        anchorItemId: 'model',
        attemptId: 'a1',
        streamEpoch: 'e1',
        chunks: { 0: '先核对文件是否存在。' },
        chunkKinds: { 0: 'reasoning' }
      }
    };
    const props = { draft: false, onSurfaceApplied: vi.fn() };
    const view = render(<SessionTimeline {...props} state={initial} />);
    const stepIds = () =>
      [...view.container.querySelectorAll('[data-process-item-id]')].map((node) =>
        node.getAttribute('data-process-item-id')
      );
    const messageNode = view.container.querySelector('[data-process-item-id="message"]');
    const thinking = view.container.querySelector('.sess-reasoning') as HTMLDetailsElement;
    expect(thinking).toBeNull();
    expect(stepIds()).toEqual(['message']);
    const saved = item('message', 'agent_message', {
      runId: 'r1',
      reasoning: '先核对文件是否存在。',
      text: '开始读取文件。',
      phase: 'commentary'
    });
    const tool = item('read', 'call', { runId: 'r1', tool: 'files.read', status: 'running' });
    view.rerender(<SessionTimeline {...props} state={stateWith([model, saved, tool], options)} />);
    expect(stepIds()).toEqual(['message', 'read']);
    expect(view.container.querySelector('[data-process-item-id="message"]')).toBe(messageNode);
    expect(view.container.querySelector('.sess-reasoning')).toBe(thinking);
    expect(thinking).toBeNull();
    const toolNode = view.container.querySelector('[data-process-item-id="read"]');
    const failed = item('read', 'call', {
      runId: 'r1',
      tool: 'files.read',
      status: 'failed',
      receipt: { outcome: 'failed', error: { message: '目标文件不存在' } }
    });
    const recovery = item('recovery', 'agent_message', {
      runId: 'r1',
      phase: 'commentary',
      text: '文件不存在，改读项目清单。'
    });
    view.rerender(
      <SessionTimeline {...props} state={stateWith([model, saved, failed, recovery], options)} />
    );
    expect(stepIds()).toEqual(['message', 'read', 'recovery']);
    expect(view.container.querySelector('[data-process-item-id="read"]')).toBe(toolNode);
    expect(screen.getByText('文件不存在，改读项目清单。')).toBeTruthy();
    expect(screen.queryByRole('button', { name: /处理过程/ })).toBeNull();
    expect((toolNode as HTMLElement).hidden).toBe(false);
    const finalPreview = stateWith([model, saved, failed, recovery], options);
    finalPreview.previews = {
      final: {
        runId: 'r1',
        anchorItemId: 'recovery',
        attemptId: 'a2',
        streamEpoch: 'e2',
        chunks: { 0: '核对完成。' },
        chunkKinds: { 0: 'reasoning' }
      }
    };
    view.rerender(<SessionTimeline {...props} state={finalPreview} />);
    const finalNode = view.container.querySelector('[data-process-item-id="final"]');
    const finalReasoning = finalNode!.querySelector('.sess-reasoning') as HTMLDetailsElement;
    expect(finalReasoning).toBeNull();
    const finished = stateWith([
      { ...model, payload: { runId: 'r1', tool: 'model.generate', status: 'succeeded' } },
      saved,
      failed,
      recovery,
      item('final', 'agent_message', {
        runId: 'r1',
        phase: 'final_answer',
        reasoning: '核对完成。',
        text: '已完成核对。'
      }),
      item('settled', 'notice', { runId: 'r1', lastEventType: 'run.settled', status: 'succeeded' })
    ]);
    view.rerender(<SessionTimeline {...props} state={finished} />);
    expect(stepIds()).toEqual(['message', 'read', 'recovery', 'final']);
    expect(view.container.querySelector('[data-process-item-id="final"]')).toBe(finalNode);
    expect(finalNode!.querySelector('.sess-reasoning')).toBe(finalReasoning);
    expect(finalReasoning).toBeNull();
    for (const turn of document.querySelectorAll<HTMLButtonElement>(
      '[data-turn-process][aria-expanded="false"]'
    ))
      fireEvent.click(turn);
    expect(screen.getByRole('button', { name: '读取文件，执行失败' })).toBeTruthy();
    expect(screen.getByText('已完成核对。')).toBeTruthy();
    expect(view.container.querySelector('[data-process-item-id="read"]')).toBe(toolNode);
    view.unmount();
    render(<SessionTimeline {...props} state={finished} />);
    for (const turn of document.querySelectorAll<HTMLButtonElement>(
      '[data-turn-process][aria-expanded="false"]'
    ))
      fireEvent.click(turn);
    expect(screen.getByText('已完成核对。')).toBeTruthy();
    expect(document.querySelector('[data-process-item-id="read"]')?.hasAttribute('hidden')).toBe(
      false
    );
  });

  it('preserves ordinary input order when legacy messages have no timeline timestamp', () => {
    const state = stateWith([
      item('first', 'user_message', {
        inputSeq: 1,
        text: '先发送的消息',
        timelineAt: '2026-09-30T00:00:00Z'
      }),
      item('second', 'user_message', { inputSeq: 2, text: '后发送的历史消息' })
    ]);
    const { container } = render(
      <SessionTimeline state={state} draft={false} onSurfaceApplied={vi.fn()} />
    );
    expect(
      Array.from(
        container.querySelectorAll('.sess-message[data-role="user"] .sess-message-bubble')
      ).map((node) => node.textContent)
    ).toEqual(['先发送的消息', '后发送的历史消息']);
  });
  it('opens mobile actions from the recorded author and time of a reply', async () => {
    const onOpen = vi.fn();
    const timelineAt = '2026-09-29T01:41:00.000Z';
    const state = stateWith([
      item('q', 'user_message', { inputSeq: 1, text: '起草说明' }),
      item('plan:draft', 'plan', {
        runId: 'draft',
        answeringInputSeq: 1,
        steps: [
          { text: '阅读资料', status: 'completed' },
          { text: '等待校对', status: 'pending' }
        ]
      }),
      item('a', 'agent_message', {
        runId: 'draft',
        answeringInputSeq: 1,
        text: '说明已整理。',
        agentProfile: { agentId: 'writing-agent', name: '写作助手' },
        timelineAt
      }),
      item('run:draft', 'notice', {
        runId: 'draft',
        answeringInputSeq: 1,
        lastEventType: 'run.settled',
        status: 'succeeded'
      })
    ]);
    render(
      <SessionConversationPane desktop={false} onMobileActions={onOpen}>
        <SessionTimeline state={state} draft={false} onSurfaceApplied={vi.fn()} />
      </SessionConversationPane>
    );
    const reply = screen.getByRole('article', { name: '写作助手 的回复' });
    expect(within(reply).getByText('写作助手')).toBeTruthy();
    expect(reply.querySelector('time')?.dateTime).toBe(timelineAt);
    fireEvent.click(within(reply).getByRole('button', { name: '更多操作' }));
    expect(onOpen).toHaveBeenCalledOnce();
    const process = within(reply).getByRole('button', { name: '工作过程' });
    expect(process.getAttribute('aria-expanded')).toBe('false');
    expect(within(reply).queryByRole('region', { name: '计划' })).toBeNull();
    fireEvent.click(process);
    const plan = within(reply).getByRole('region', { name: '计划' });
    expect(plan.compareDocumentPosition(within(reply).getByText('说明已整理。'))).toBe(
      Node.DOCUMENT_POSITION_FOLLOWING
    );
    expect(plan.textContent).toContain('1/2');
    fireEvent.click(within(plan).getByRole('button', { name: '计划' }));
    expect(within(plan).getAllByRole('listitem')).toHaveLength(2);
    const tools = within(within(reply).getByRole('group', { name: '回复操作' }));
    expect(tools.getByRole('button', { name: '复制回复' })).toBeTruthy();
  });

  it('keeps the checkpoint action beside a mobile message', () => {
    const restore = vi.fn();
    const state = stateWith([item('q', 'user_message', { inputSeq: 1, text: '起草说明' })]);
    render(
      <SessionConversationPane desktop={false} onMobileActions={vi.fn()}>
        <SessionTimeline
          state={state}
          draft={false}
          onSurfaceApplied={vi.fn()}
          onRestore={restore}
        />
      </SessionConversationPane>
    );
    const tools = within(screen.getByRole('group', { name: '消息操作' }));
    fireEvent.click(tools.getByRole('button', { name: '回到此检查点' }));
    expect(restore).toHaveBeenCalledWith(1);
  });

  it('quotes only the selected original URL without changing channel text or opening a link', async () => {
    const insert = vi.fn();
    const open = vi.spyOn(window, 'open');
    const document = 'https://team.feishu.cn/docx/Plan?from=chat#summary';
    const wiki = 'https://team.feishu.cn/wiki/Review';
    const text = '核对 [方案](' + document + ') 和 ' + wiki + '。另见 ' + document;
    const state = stateWith([
      item('q', 'user_message', { inputSeq: 1, text }),
      item('a', 'agent_message', {
        runId: 'r1',
        answeringInputSeq: 1,
        text: '<think>https://internal.example/thought</think>参考 [来源](https://news.example/a_(b))'
      })
    ]);
    render(
      <SessionTimeline
        state={state}
        draft={false}
        onSurfaceApplied={vi.fn()}
        onReferenceLink={insert}
      />
    );
    expect(screen.getByText(text)).toBeTruthy();
    const action = { name: '引用链接到输入框' };
    fireEvent.click(
      within(screen.getByRole('group', { name: '消息操作' })).getByRole('button', action)
    );
    expect(insert).not.toHaveBeenCalled();
    const picker = within(await screen.findByRole('dialog', { name: '选择要引用的链接' }));
    expect(picker.getAllByRole('button')).toHaveLength(2);
    fireEvent.click(picker.getByRole('button', { name: document }));
    expect(insert).toHaveBeenCalledWith(document);
    fireEvent.click(
      within(screen.getByRole('group', { name: '回复操作' })).getByRole('button', action)
    );
    expect(insert).toHaveBeenLastCalledWith('https://news.example/a_(b)');
    expect(open).not.toHaveBeenCalled();
  });

  it('keeps unsafe, code, picture and non-writable links out of message actions', () => {
    const state = stateWith([
      item('q', 'user_message', {
        inputSeq: 1,
        text: 'http://example.org https://u:p@example.org `https://code.example` ![图](https://image.example) javascript:https://unsafe.example'
      })
    ]);
    const view = render(
      <SessionTimeline
        state={state}
        draft={false}
        onSurfaceApplied={vi.fn()}
        onReferenceLink={vi.fn()}
      />
    );
    expect(screen.queryByRole('button', { name: '引用链接到输入框' })).toBeNull();
    view.rerender(
      <SessionTimeline
        state={stateWith([
          item('q', 'user_message', { inputSeq: 1, text: 'https://news.example' })
        ])}
        draft={false}
        onSurfaceApplied={vi.fn()}
      />
    );
    expect(screen.queryByRole('button', { name: '引用链接到输入框' })).toBeNull();
  });

  it('keeps reply authors accessible without heading rows across steers and paginated history', () => {
    const agentProfile = { agentId: 'writing-agent', name: '写作助手' };
    const messages = [
      item('q1', 'user_message', { inputSeq: 1, text: '起草说明' }),
      item('a1', 'agent_message', { runId: 'draft', answeringInputSeq: 1, text: '开始起草。' }),
      item('steer', 'user_message', { inputSeq: 2, text: '请用中文' }),
      item('a2', 'agent_message', {
        runId: 'draft',
        answeringInputSeq: 2,
        text: '这是中文说明。',
        agentProfile
      }),
      item('q3', 'user_message', { inputSeq: 3, text: '再写一个例子' }),
      item('a3', 'agent_message', {
        runId: 'example',
        answeringInputSeq: 3,
        text: '这里是例子。',
        agentProfile
      })
    ];
    const props = { draft: false, onSurfaceApplied: vi.fn() };
    const view = render(<SessionTimeline {...props} state={stateWith(messages)} />);
    const rounds = [...view.container.querySelectorAll('.sess-round')];
    expect(rounds.map((round) => round.querySelectorAll('.sess-turn-head').length)).toEqual([
      0, 0, 0
    ]);
    expect(screen.queryByText('写作助手')).toBeNull();
    expect(screen.getAllByRole('article', { name: '写作助手 的回复' })).toHaveLength(3);
    expect(screen.queryByText('KeeCo')).toBeNull();
    expect(rounds[1]?.textContent).toContain('请用中文');
    expect(rounds[1]?.textContent).toContain('这是中文说明。');
    view.rerender(<SessionTimeline {...props} state={stateWith(messages.slice(2))} />);
    expect(view.container.querySelector('.sess-turn-head')).toBeNull();
    expect(screen.getAllByRole('article', { name: '写作助手 的回复' })).toHaveLength(2);
  });

  it('shows the bound agent for its processing and reply without relabelling default-assistant history', () => {
    const state = stateWith([
      item('old', 'agent_message', {
        runId: 'old-run',
        answeringInputSeq: 1,
        text: '默认助手回复'
      }),
      item('new', 'agent_message', {
        runId: 'new-run',
        answeringInputSeq: 2,
        text: '报告智能体回复',
        agentProfile: { agentId: 'report-agent', name: 'Agent 行业发展报告' }
      })
    ]);
    render(<SessionTimeline state={state} draft={false} onSurfaceApplied={vi.fn()} />);
    expect(
      within(screen.getByRole('article', { name: 'KeeCo 的回复' })).getByText('默认助手回复')
    ).toBeTruthy();
    expect(
      within(screen.getByRole('article', { name: 'Agent 行业发展报告 的回复' })).getByText(
        '报告智能体回复'
      )
    ).toBeTruthy();
  });
  it('shows an outgoing message at the bottom of an open empty session without history actions', () => {
    const props = { state: stateWith([]), draft: false, onSurfaceApplied: vi.fn() };
    const view = render(<SessionTimeline {...props} />);
    const scroll = screen.getByLabelText('会话时间线');
    Object.defineProperties(scroll, {
      scrollHeight: { value: 1000 },
      clientHeight: { value: 400 }
    });
    fireEvent.scroll(scroll);
    view.rerender(<SessionTimeline {...props} outgoingMessage="手机消息" />);
    expect(scroll.scrollTop).toBe(600);
    expect(screen.queryByText('还没有消息')).toBeNull();
    const message = screen.getByText('手机消息').closest('.sess-message');
    expect(message?.hasAttribute('data-item-id')).toBe(false);
    expect(message?.querySelector('button')).toBeNull();
  });

  it('returns to the bottom after sending or switching sessions, then follows the reply', () => {
    const current = item('current', 'agent_message', { text: '当前内容' });
    const state = stateWith([current]);
    const props = { state, draft: false, onSurfaceApplied: vi.fn() };
    const view = render(<SessionTimeline {...props} sessionKey="s1" bottomRequest={0} />);
    const scroll = screen.getByLabelText('会话时间线');
    Object.defineProperties(scroll, {
      scrollHeight: { value: 1000, configurable: true },
      clientHeight: { value: 400, configurable: true }
    });
    scroll.scrollTop = 100;
    fireEvent.scroll(scroll);
    view.rerender(<SessionTimeline {...props} sessionKey="s1" bottomRequest={1} />);
    expect(scroll.scrollTop).toBe(600);
    expect(screen.queryByRole('button', { name: '滚动到底部' })).toBeNull();
    fireEvent.scroll(scroll);
    Object.defineProperty(scroll, 'scrollHeight', { value: 1200, configurable: true });
    const reply = { ...state, items: { current: { ...current, revision: 2 } } };
    view.rerender(<SessionTimeline {...props} state={reply} sessionKey="s1" bottomRequest={1} />);
    expect(scroll.scrollTop).toBe(800);
    scroll.scrollTop = 100;
    fireEvent.scroll(scroll);
    // Re-renders of the same send do not repeatedly pull the reader down.
    view.rerender(<SessionTimeline {...props} state={reply} sessionKey="s1" bottomRequest={1} />);
    expect(scroll.scrollTop).toBe(100);
    view.rerender(<SessionTimeline {...props} sessionKey="s2" bottomRequest={1} />);
    expect(scroll.scrollTop).toBe(800);
    expect(screen.queryByRole('button', { name: '有新内容' })).toBeNull();
    expect(screen.queryByRole('button', { name: '滚动到底部' })).toBeNull();
  });

  it('floats its tail over the end of the transcript, as the last thing in the scroll area', () => {
    const current = item('current', 'agent_message', { text: '当前内容' });
    const state = stateWith([current]);
    const props = { state, draft: false, onSurfaceApplied: vi.fn() };
    render(<SessionTimeline {...props} tail={() => <p>会话状态</p>} />);
    const scroll = screen.getByLabelText('会话时间线');
    const tail = scroll.querySelector(':scope > .sess-scroll-tail');
    expect(tail?.textContent).toBe('会话状态');
    expect(tail?.previousElementSibling).toBe(scroll.querySelector('.sess-column'));
    expect(scroll.lastElementChild).toBe(tail);
    // Nothing floats there when the page has no status to show.
    const bare = render(<SessionTimeline {...props} />);
    const bareScroll = within(bare.container).getByLabelText('会话时间线');
    expect(bareScroll.querySelector('.sess-scroll-tail')?.childElementCount).toBe(0);
  });

  it('opens a timeline with an overview at the top and follows the next explicit send', () => {
    const current = item('current', 'agent_message', { text: '当前内容' });
    const state = stateWith([current]);
    const onLoadOlder = vi.fn(async () => undefined);
    const props = { state, draft: false, onSurfaceApplied: vi.fn(), hasOlder: true, onLoadOlder };
    const view = render(<SessionTimeline {...props} bottomRequest={1} />);
    const scroll = screen.getByLabelText('会话时间线');
    Object.defineProperties(scroll, {
      scrollHeight: { value: 1000, configurable: true },
      clientHeight: { value: 400, configurable: true }
    });
    scroll.scrollTop = 600;
    const scrollIntro = <h2>工作总览</h2>;
    view.rerender(<SessionTimeline {...props} bottomRequest={1} scrollIntro={scrollIntro} />);
    expect(scroll.firstElementChild?.textContent).toBe('工作总览');
    expect(scroll.scrollTop).toBe(0);
    expect(within(scroll).getByRole('button', { name: '加载更早的对话' })).toBeTruthy();

    const updated = stateWith([{ ...current, revision: 2 }]);
    view.rerender(
      <SessionTimeline {...props} bottomRequest={1} state={updated} scrollIntro={scrollIntro} />
    );
    expect(scroll.scrollTop).toBe(0);

    view.rerender(<SessionTimeline {...props} bottomRequest={2} scrollIntro={scrollIntro} />);
    expect(scroll.scrollTop).toBe(600);
  });

  it('keeps the latest question fully visible when only the bottom padding would clip it', () => {
    const state = stateWith([
      item('prompt', 'user_message', { text: '最近的问题' }),
      item('reply', 'agent_message', { text: '最近的回复' })
    ]);
    const props = { state, draft: false, onSurfaceApplied: vi.fn() };
    const view = render(<SessionTimeline {...props} />);
    const scroll = screen.getByLabelText('会话时间线');
    let roundHeight = 532;
    Object.defineProperties(scroll, {
      clientHeight: { value: 542 },
      scrollHeight: { get: () => roundHeight + 64 }
    });
    const round = scroll.querySelector('[data-timeline-anchor="prompt"]')!;
    vi.spyOn(round, 'getBoundingClientRect').mockImplementation(() => {
      const top = 32 - scroll.scrollTop;
      return { top, bottom: top + roundHeight, height: roundHeight } as DOMRect;
    });

    view.rerender(<SessionTimeline {...props} bottomRequest={1} />);
    expect(scroll.scrollTop).toBe(32);
    expect(round.getBoundingClientRect().top).toBe(0);

    roundHeight = 700;
    view.rerender(<SessionTimeline {...props} bottomRequest={2} />);
    expect(scroll.scrollTop).toBe(222);
  });

  it('avoids duplicate positioning and preserves manual disclosure and reading positions', () => {
    let resize!: () => void;
    vi.stubGlobal(
      'ResizeObserver',
      class {
        constructor(callback: () => void) {
          resize = callback;
        }
        observe() {}
        disconnect() {}
      }
    );
    const current = item('current', 'agent_message', { text: '当前内容' });
    const state = stateWith([current]);
    const props = { state, draft: false, onSurfaceApplied: vi.fn() };
    const content = (
      <details>
        <summary>展开历史详情</summary>详细内容
      </details>
    );
    const view = render(<SessionTimeline {...props}>{content}</SessionTimeline>);
    const scroll = screen.getByLabelText('会话时间线');
    let top = 0;
    const writeTop = vi.fn((value: number) => {
      top = value;
    });
    Object.defineProperties(scroll, {
      scrollHeight: { value: 1000, configurable: true },
      clientHeight: { value: 400, configurable: true },
      scrollTop: { get: () => top, set: writeTop, configurable: true }
    });
    act(() => resize());
    expect(top).toBe(600);
    fireEvent.scroll(scroll);
    act(() => {
      resize();
      resize();
    });
    view.rerender(
      <SessionTimeline
        {...props}
        state={{
          ...state,
          items: {
            current: { ...current, revision: 2 }
          }
        }}
      >
        {content}
      </SessionTimeline>
    );
    expect(writeTop).toHaveBeenCalledTimes(1);
    // A manual expansion pauses follow before the resulting resize notification.
    fireEvent.click(screen.getByText('展开历史详情'));
    Object.defineProperty(scroll, 'scrollHeight', { value: 1400, configurable: true });
    act(() => resize());
    expect(top).toBe(600);
    expect(writeTop).toHaveBeenCalledTimes(1);
    scroll.scrollTop = 100;
    fireEvent.scroll(scroll);
    act(() => resize());
    expect(top).toBe(100);
    // Entering the follow threshold does not itself snap the scrollbar.
    scroll.scrollTop = 950;
    fireEvent.scroll(scroll);
    expect(top).toBe(950);
    act(() => resize());
    expect(top).toBe(1000);
  });

  it('does not mistake programmatic bottom scrolling for reaching the history threshold', () => {
    const current = item('current', 'agent_message', { text: '当前内容' });
    const state = stateWith([current]);
    const onLoadOlder = vi.fn().mockResolvedValue(undefined);
    const props = { state, draft: false, onSurfaceApplied: vi.fn(), hasOlder: true, onLoadOlder };
    const view = render(<SessionTimeline {...props} />);
    const scroll = screen.getByLabelText('会话时间线');
    Object.defineProperties(scroll, {
      scrollHeight: { value: 440, configurable: true },
      clientHeight: { value: 400, configurable: true }
    });
    view.rerender(<SessionTimeline {...props} bottomRequest={1} />);
    expect(scroll.scrollTop).toBe(40);
    fireEvent.scroll(scroll);
    expect(onLoadOlder).not.toHaveBeenCalled();
    expect(screen.queryByRole('button', { name: '滚动到底部' })).toBeNull();
  });

  it('loads pages without a scroll gesture until there is a screen of earlier history', async () => {
    let finish!: () => void;
    let resize!: () => void;
    vi.stubGlobal(
      'ResizeObserver',
      class {
        constructor(callback: () => void) {
          resize = callback;
        }
        observe() {}
        disconnect() {}
      }
    );
    const onLoadOlder = vi.fn(() => new Promise<void>((resolve) => (finish = resolve)));
    const reply = item('recent', 'agent_message', { text: '最新回复' });
    const props = { draft: false, onSurfaceApplied: vi.fn(), onLoadOlder };
    const recent = stateWith([reply]);
    const view = render(<SessionTimeline {...props} state={recent} />);
    const scroll = screen.getByLabelText('会话时间线');
    let viewportHeight = 400;
    let transcriptHeight = 260;
    Object.defineProperties(scroll, {
      clientHeight: { get: () => viewportHeight },
      scrollHeight: { get: () => Math.max(viewportHeight, transcriptHeight) }
    });

    view.rerender(<SessionTimeline {...props} state={recent} hasOlder />);
    expect(onLoadOlder).toHaveBeenCalledTimes(1);
    view.rerender(<SessionTimeline {...props} state={recent} hasOlder loadingOlder />);
    act(() => resize());
    expect(onLoadOlder).toHaveBeenCalledTimes(1);

    await act(async () => finish());
    const prompt = item('prompt', 'user_message', { text: '最新回复对应的问题' });
    const partialHistory = stateWith([prompt, reply]);
    // The question is restored, but there is still little content above the viewport.
    transcriptHeight = 620;
    view.rerender(<SessionTimeline {...props} state={partialHistory} hasOlder />);
    expect(onLoadOlder).toHaveBeenCalledTimes(2);
    expect(screen.getByText('最新回复对应的问题')).toBeTruthy();

    await act(async () => finish());
    const previous = item('previous', 'user_message', { text: '更早的问题' });
    const scrollableHistory = stateWith([previous, prompt, reply]);
    transcriptHeight = 900;
    view.rerender(<SessionTimeline {...props} state={scrollableHistory} hasOlder />);
    expect(onLoadOlder).toHaveBeenCalledTimes(2);
    expect(scroll.scrollTop).toBe(500);

    viewportHeight = 800;
    act(() => resize());
    expect(onLoadOlder).toHaveBeenCalledTimes(3);
    await act(async () => finish());
    view.rerender(<SessionTimeline {...props} state={scrollableHistory} />);
    act(() => resize());
    expect(onLoadOlder).toHaveBeenCalledTimes(3);
  });

  it.each(['admitted input', 'admitted input without run', 'recorded sequence', 'paired device'])(
    'restores the question of a scrollable round from %s',
    async (source) => {
      if (source === 'paired device')
        vi.spyOn(await import('./SessionAccess'), 'useRemoteSession').mockReturnValue({
          deviceId: 'remote',
          sessionId: 's1',
          grantId: 'grant',
          pairingId: 'pair'
        });
      const input = {
        id: 'prompt',
        inputSeq: 7,
        kind: 'advance' as const,
        status: 'processed' as const,
        targetRunId: null,
        claim: source === 'admitted input' ? { claimedByRun: 'run' } : null,
        blockedReason: null,
        createdAt: ''
      };
      const reply = item('recent', 'agent_message', { runId: 'run', text: '近期回复' });
      const historyReply =
        source === 'recorded sequence'
          ? item('recent', 'agent_message', { runId: 'run', inputSeq: 7, text: '近期回复' })
          : reply;
      const inputs = source === 'recorded sequence' ? [] : [input];
      const prompt = item('input:prompt', 'user_message', {
        inputId: input.id,
        inputSeq: input.inputSeq,
        text: '同一轮的提问'
      });
      const onLoadOlder = vi.fn().mockResolvedValue(undefined);
      const props = { draft: false, onSurfaceApplied: vi.fn(), onLoadOlder };
      const view = render(<SessionTimeline {...props} state={stateWith([reply])} />);
      const scroll = screen.getByLabelText('会话时间线');
      Object.defineProperties(scroll, {
        clientHeight: { value: 400 },
        scrollHeight: { value: 840 }
      });
      let roundTop = -450;
      vi.spyOn(
        scroll.querySelector('[data-timeline-anchor="lead"]')!,
        'getBoundingClientRect'
      ).mockImplementation(() => ({ top: roundTop, bottom: 360 }) as DOMRect);

      view.rerender(<SessionTimeline {...props} state={stateWith([reply])} hasOlder />);
      view.rerender(
        <SessionTimeline {...props} state={stateWith([historyReply], { inputs })} hasOlder />
      );
      if (source !== 'paired device') {
        expect(onLoadOlder).not.toHaveBeenCalled();
        roundTop = -32;
        await act(async () => {
          view.rerender(
            <SessionTimeline {...props} state={stateWith([historyReply], { inputs })} hasOlder />
          );
        });
      }
      expect(onLoadOlder).toHaveBeenCalledOnce();
      expect(onLoadOlder).toHaveBeenCalledWith('question');
      view.rerender(
        <SessionTimeline
          {...props}
          state={stateWith([prompt, historyReply], { inputs })}
          hasOlder
        />
      );
      expect(screen.getByText('同一轮的提问')).toBeTruthy();
      expect(screen.getByText('近期回复')).toBeTruthy();
      expect(onLoadOlder).toHaveBeenCalledOnce();
    }
  );

  it('prefetches history only while scrolling toward the top, without duplicate requests', async () => {
    let finish!: () => void;
    const loadOlder = vi.fn(
      () =>
        new Promise<void>((resolve) => {
          finish = resolve;
        })
    );
    const state = stateWith([item('current', 'agent_message', { text: '当前内容' })]);
    const props = { state, draft: false, onSurfaceApplied: vi.fn(), onLoadOlder: loadOlder };
    const view = render(<SessionTimeline {...props} hasOlder />);
    const scroll = screen.getByLabelText('会话时间线');
    Object.defineProperties(scroll, {
      scrollHeight: { value: 1000, configurable: true },
      clientHeight: { value: 400, configurable: true }
    });
    expect(screen.queryByRole('button', { name: /加载.*消息/ })).toBeNull();
    expect(loadOlder).not.toHaveBeenCalled();
    scroll.scrollTop = 120;
    fireEvent.scroll(scroll);
    expect(loadOlder).not.toHaveBeenCalled();
    scroll.scrollTop = 401;
    fireEvent.scroll(scroll);
    expect(loadOlder).not.toHaveBeenCalled();
    scroll.scrollTop = 400;
    // Near both ends of a short viewport, browsing history takes priority over bottom-follow.
    Object.defineProperty(scroll, 'scrollHeight', { value: 850, configurable: true });
    fireEvent.scroll(scroll);
    fireEvent.scroll(scroll);
    expect(loadOlder).toHaveBeenCalledTimes(1);
    expect(scroll.scrollTop).toBe(400);
    expect(screen.getByRole('button', { name: '滚动到底部' })).toBeTruthy();
    await act(async () => finish());
    view.rerender(<SessionTimeline {...props} hasOlder loadingOlder />);
    fireEvent.scroll(scroll);
    expect(screen.getByRole('status').textContent).toBe('正在加载历史消息…');
    expect(loadOlder).toHaveBeenCalledTimes(1);

    const firstPage = sessionViewReducer(state, {
      type: 'olderItemsLoaded',
      items: [item('older', 'user_message', { text: '较早的问题' })]
    });
    Object.defineProperty(scroll, 'scrollHeight', { value: 1000, configurable: true });
    view.rerender(<SessionTimeline {...props} state={firstPage} hasOlder />);
    expect(scroll.scrollTop).toBe(550);
    expect(loadOlder).toHaveBeenCalledTimes(2);

    await act(async () => finish());
    const secondPage = sessionViewReducer(firstPage, {
      type: 'olderItemsLoaded',
      items: [item('earlier', 'user_message', { text: '更早的问题' })]
    });
    Object.defineProperty(scroll, 'scrollHeight', { value: 1400, configurable: true });
    view.rerender(<SessionTimeline {...props} state={secondPage} hasOlder />);
    fireEvent.scroll(scroll);
    expect(scroll.scrollTop).toBe(950);
    expect(loadOlder).toHaveBeenCalledTimes(2);
  });

  it('loads at the top on upward trackpad input and offers a local retry on failure', async () => {
    let finish!: () => void;
    const onLoadOlder = vi.fn(
      () =>
        new Promise<void>((resolve) => {
          finish = resolve;
        })
    );
    const state = stateWith([item('current', 'agent_message', { text: '当前内容' })]);
    const props = { state, draft: false, onSurfaceApplied: vi.fn(), hasOlder: true, onLoadOlder };
    const view = render(<SessionTimeline {...props} />);
    const scroll = screen.getByLabelText('会话时间线');
    Object.defineProperties(scroll, {
      scrollHeight: { value: 1000, configurable: true },
      clientHeight: { value: 400, configurable: true }
    });
    scroll.scrollTop = 300;
    fireEvent.wheel(scroll, { deltaY: -1.5 });
    scroll.scrollTop = 0;
    fireEvent.wheel(scroll, { deltaY: 1.5 });
    fireEvent.wheel(scroll, { deltaX: -20, deltaY: 0 });
    fireEvent.wheel(scroll, { deltaY: -1.5, ctrlKey: true });
    expect(onLoadOlder).not.toHaveBeenCalled();
    fireEvent.wheel(scroll, { deltaY: -1.5 });
    fireEvent.wheel(scroll, { deltaY: -0.5 });
    fireEvent.scroll(scroll);
    expect(onLoadOlder).toHaveBeenCalledTimes(1);
    expect(scroll.scrollTop).toBe(0);
    await act(async () => finish());
    view.rerender(<SessionTimeline {...props} olderHistoryFailed />);
    fireEvent.wheel(scroll, { deltaY: -0.5 });
    expect(onLoadOlder).toHaveBeenCalledTimes(1);
    expect(screen.getByRole('status').textContent).toBe('历史消息加载失败');
    expect(screen.getByText('当前内容')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: '重试' }));
    expect(onLoadOlder).toHaveBeenCalledTimes(2);
    await act(async () => finish());
    view.rerender(<SessionTimeline {...props} loadingOlder />);
    fireEvent.wheel(scroll, { deltaY: -1 });
    view.rerender(<SessionTimeline {...props} hasOlder={false} />);
    fireEvent.wheel(scroll, { deltaY: -1 });
    expect(onLoadOlder).toHaveBeenCalledTimes(2);
  });

  it('groups trackpad history requests until an upward gesture pauses or reverses', async () => {
    const onLoadOlder = vi.fn().mockResolvedValue(undefined);
    const state = stateWith([item('current', 'agent_message', { text: '当前内容' })]);
    const clock = vi.spyOn(performance, 'now').mockReturnValue(1000);
    render(
      <SessionTimeline
        state={state}
        draft={false}
        hasOlder
        onLoadOlder={onLoadOlder}
        onSurfaceApplied={vi.fn()}
      />
    );
    const scroll = screen.getByLabelText('会话时间线');
    Object.defineProperties(scroll, {
      scrollHeight: { value: 1000, configurable: true },
      clientHeight: { value: 400, configurable: true }
    });
    scroll.scrollTop = 300;
    fireEvent.scroll(scroll);
    fireEvent.wheel(scroll, { deltaY: -10 });
    scroll.scrollTop = 230;
    await act(async () => fireEvent.scroll(scroll));
    expect(onLoadOlder).toHaveBeenCalledTimes(1);

    clock.mockReturnValue(1040);
    fireEvent.wheel(scroll, { deltaY: -10 });
    scroll.scrollTop = 0;
    fireEvent.scroll(scroll);
    fireEvent.wheel(scroll, { deltaY: -2 });
    expect(onLoadOlder).toHaveBeenCalledTimes(1);

    clock.mockReturnValue(1400);
    await act(async () => fireEvent.wheel(scroll, { deltaY: -12 }));
    expect(onLoadOlder).toHaveBeenCalledTimes(2);

    clock.mockReturnValue(1420);
    fireEvent.wheel(scroll, { deltaY: 18 });
    scroll.scrollTop = 18;
    fireEvent.scroll(scroll);
    expect(onLoadOlder).toHaveBeenCalledTimes(2);

    clock.mockReturnValue(1460);
    fireEvent.wheel(scroll, { deltaY: -20 });
    scroll.scrollTop = 0;
    await act(async () => fireEvent.scroll(scroll));
    expect(onLoadOlder).toHaveBeenCalledTimes(3);
    clock.mockRestore();
  });

  it('preserves the reading anchor when history arrives alongside a growing reply', () => {
    const current = item('current', 'user_message', { text: '当前问题' });
    const initial = stateWith([current]);
    const props = { draft: false, onSurfaceApplied: vi.fn() };
    const view = render(<SessionTimeline {...props} state={initial} />);
    const scroll = screen.getByLabelText('会话时间线');
    Object.defineProperties(scroll, {
      scrollHeight: { value: 1000, configurable: true },
      clientHeight: { value: 400, configurable: true }
    });
    const anchor = scroll.querySelector<HTMLElement>('[data-timeline-anchor="current"]')!;
    let anchorTop = 20;
    vi.spyOn(anchor, 'getBoundingClientRect').mockImplementation(
      () =>
        ({
          top: anchorTop,
          bottom: anchorTop + 200
        }) as DOMRect
    );
    scroll.scrollTop = 40;
    fireEvent.scroll(scroll);
    const older = item('older', 'user_message', {
      text: '历史问题',
      historical: true,
      historicalAt: '2020-01-01'
    });
    const history = sessionViewReducer(initial, { type: 'olderItemsLoaded', items: [older] });
    // History moves the anchor by 300px; a simultaneous reply adds another 200px below it.
    anchorTop = 320;
    Object.defineProperty(scroll, 'scrollHeight', { value: 1500, configurable: true });
    view.rerender(<SessionTimeline {...props} state={history} />);
    expect(scroll.scrollTop).toBe(340);
    expect(screen.queryByRole('button', { name: '有新内容' })).toBeNull();
  });

  it('keeps the same visible message when prepended history moves it into a different round', () => {
    const supplement = item('supplement', 'notice', {
      text: '较早的会话通知',
      historical: true,
      historicalAt: '2026-01-01'
    });
    const reply = item('reading', 'agent_message', {
      text: '正在阅读的回复',
      historical: true,
      historicalAt: '2026-01-03'
    });
    const initial = stateWith([supplement, reply]);
    const props = { draft: false, onSurfaceApplied: vi.fn() };
    const view = render(<SessionTimeline {...props} state={initial} />);
    const scroll = screen.getByLabelText('会话时间线');
    let transcriptHeight = 1000;
    let replyOffset = 60;
    Object.defineProperties(scroll, {
      scrollHeight: { get: () => transcriptHeight },
      clientHeight: { value: 400 }
    });
    vi.spyOn(Element.prototype, 'getBoundingClientRect').mockImplementation(function (
      this: Element
    ) {
      if (this.matches('[data-process-item-id="reading"], [data-item-id="reading"]')) {
        const top = replyOffset - scroll.scrollTop;
        return { top, bottom: top + 150 } as DOMRect;
      }
      if (this.matches('[data-timeline-anchor]'))
        return { top: -scroll.scrollTop, bottom: 1000 - scroll.scrollTop } as DOMRect;
      return { top: 0, bottom: 0 } as DOMRect;
    });
    const original = scroll.querySelector('[data-item-id="reading"]')!;
    scroll.scrollTop = 40;
    fireEvent.scroll(scroll);

    const question = item('earlier', 'user_message', {
      text: '该回复对应的问题',
      historical: true,
      historicalAt: '2026-01-02'
    });
    const history = sessionViewReducer(initial, { type: 'olderItemsLoaded', items: [question] });
    // The already hydrated notice still sorts first. The growth below the reply is unrelated.
    replyOffset = 360;
    transcriptHeight = 1500;
    view.rerender(<SessionTimeline {...props} state={history} />);
    expect(original.isConnected).toBe(false);
    expect(scroll.scrollTop).toBe(340);
    expect(scroll.querySelector('[data-item-id="reading"]')?.getBoundingClientRect().top).toBe(20);
  });

  it('follows content at the bottom but does not pull a reader back after scrolling up', () => {
    const current = item('current', 'agent_message', { text: '当前内容' });
    const initial = stateWith([current]);
    const props = { draft: false, onSurfaceApplied: vi.fn() };
    const view = render(<SessionTimeline {...props} state={initial} />);
    const scroll = screen.getByLabelText('会话时间线');
    Object.defineProperties(scroll, {
      scrollHeight: { value: 1000, configurable: true },
      clientHeight: { value: 400, configurable: true }
    });
    const updated = { ...initial, items: { current: { ...current, revision: 2 } } };
    view.rerender(<SessionTimeline {...props} state={updated} />);
    expect(scroll.scrollTop).toBe(600);
    scroll.scrollTop = 100;
    fireEvent.scroll(scroll);
    view.rerender(
      <SessionTimeline
        {...props}
        state={{
          ...updated,
          items: { current: { ...current, revision: 3 } }
        }}
      />
    );
    expect(scroll.scrollTop).toBe(100);
  });

  it('distinguishes manual scrolling and history loading from incoming content', () => {
    const current = item('current', 'agent_message', { text: '当前内容' });
    const initial = stateWith([current]);
    const props = { draft: false, onSurfaceApplied: vi.fn() };
    const view = render(<SessionTimeline {...props} state={initial} />);
    const scroll = screen.getByLabelText('会话时间线');
    Object.defineProperties(scroll, {
      scrollHeight: { value: 1000, configurable: true },
      clientHeight: { value: 400, configurable: true }
    });
    scroll.scrollTop = 100;
    fireEvent.scroll(scroll);
    expect(screen.getByRole('button', { name: '滚动到底部' })).toBeTruthy();
    expect(screen.queryByRole('button', { name: '有新内容' })).toBeNull();
    const older = item('older', 'user_message', {
      text: '历史内容',
      historical: true,
      historicalAt: '2020-01-01'
    });
    const history = sessionViewReducer(initial, { type: 'olderItemsLoaded', items: [older] });
    view.rerender(<SessionTimeline {...props} state={history} />);
    expect(screen.getByRole('button', { name: '滚动到底部' })).toBeTruthy();
    view.rerender(
      <SessionTimeline
        {...props}
        state={{
          ...history,
          items: {
            ...history.items,
            current: { ...current, revision: 2, payload: { text: '真实的新内容' } }
          }
        }}
      />
    );
    fireEvent.click(screen.getByRole('button', { name: '有新内容' }));
    expect(scroll.scrollTop).toBe(600);
    expect(screen.queryByRole('button', { name: '有新内容' })).toBeNull();
  });
  it('only treats received preview text as new content, not preview bookkeeping', () => {
    const initial = stateWith([item('current', 'agent_message', { text: '当前内容' })]);
    const props = { draft: false, onSurfaceApplied: vi.fn() };
    const view = render(<SessionTimeline {...props} state={initial} />);
    const scroll = screen.getByLabelText('会话时间线');
    Object.defineProperties(scroll, {
      scrollHeight: { value: 1000, configurable: true },
      clientHeight: { value: 400, configurable: true }
    });
    scroll.scrollTop = 100;
    fireEvent.scroll(scroll);
    const waiting = {
      ...initial,
      previews: { next: { streamEpoch: 'epoch', attemptId: 'attempt', chunks: {} } }
    };
    view.rerender(<SessionTimeline {...props} state={waiting} />);
    expect(screen.getByRole('button', { name: '滚动到底部' })).toBeTruthy();
    view.rerender(
      <SessionTimeline
        {...props}
        state={{
          ...waiting,
          previews: { next: { ...waiting.previews.next, chunks: { 0: '新消息' } } }
        }}
      />
    );
    expect(screen.getByRole('button', { name: '有新内容' })).toBeTruthy();
  });

  it('renders the confirmed reply outside the collapsed process after a duplicate finish summary', () => {
    const text = '你想先推进哪个具体任务？';
    const items = [
      item('message:r1:c1', 'agent_message', { runId: 'r1', callId: 'c1', text }),
      item('finish', 'call', { runId: 'r1', tool: 'agent.finish', status: 'succeeded' }),
      item('run:r1', 'agent_message', {
        runId: 'r1',
        status: 'succeeded',
        lastEventType: 'run.settled',
        text
      })
    ];
    render(<SessionTimeline state={stateWith(items)} draft={false} onSurfaceApplied={vi.fn()} />);
    expect(screen.getByText(text)).toBeTruthy();
    expect(screen.getAllByText(text)).toHaveLength(1);
  });

  it('names delegation reconcile notices instead of showing the raw notice kind', () => {
    const items = [
      item('input1', 'user_message', { text: '委派远端任务', inputSeq: 1 }),
      item('notice:stall', 'notice', {
        orderKey: 'delegation:del-1',
        targetScope: 'cloud:tenant-9',
        reason: 'credential_rejected',
        firstRefusedAt: 1,
        observedAt: 2,
        attempts: 3,
        lastEventType: 'delegation.pending_stall'
      }),
      item('notice:refused', 'notice', {
        orderKey: 'delegation:del-2',
        targetScope: 'cloud:tenant-9',
        outcome: 'refused',
        reason: 'permission_denied',
        observedAt: 2,
        lastEventType: 'delegation.reconcile_refused'
      }),
      item('notice:local', 'notice', {
        orderKey: 'delegation:del-3',
        targetScope: 'cloud:tenant-9',
        outcome: 'local_failure',
        reason: 'socket hang up',
        observedAt: 2,
        lastEventType: 'delegation.reconcile_local_failure'
      }),
      item('notice:plain', 'notice', { lastEventType: 'some.future.event' })
    ];
    render(<SessionTimeline state={stateWith(items)} draft={false} onSurfaceApplied={vi.fn()} />);
    expect(screen.getByText('委派长时间未推进 · 访问凭据被拒绝')).toBeTruthy();
    expect(screen.getByText('委派核对被拒绝 · 没有权限')).toBeTruthy();
    expect(screen.getByText('委派核对未通过')).toBeTruthy();
    expect(screen.getByText('提示')).toBeTruthy();
    expect(screen.queryByText('notice')).toBeNull();
    expect(screen.queryByText(/credential_rejected|permission_denied|socket hang up/)).toBeNull();
  });

  it('keeps an applied tool review out of the reply', () => {
    const items = [
      item('input1', 'user_message', { text: '你好', inputSeq: 1 }),
      item('decision1', 'notice', {
        runId: 'r1',
        sourceInputSeq: 1,
        lastEventType: 'decision.recorded',
        decision: {
          point: 'tool.execution.admit',
          providerKind: 'llm',
          choice: 'allow',
          status: 'applied'
        }
      }),
      item('reply1', 'agent_message', {
        runId: 'r1',
        sourceInputSeq: 1,
        text: '你好！有什么可以帮你的吗？'
      })
    ];
    const { container } = render(
      <SessionTimeline state={stateWith(items)} draft={false} onSurfaceApplied={vi.fn()} />
    );
    expect(screen.getByText('你好！有什么可以帮你的吗？')).toBeTruthy();
    expect(container.querySelector('[data-kind="decision"]')).toBeNull();
    expect(container.querySelectorAll('.sess-turn')).toHaveLength(1);
  });

  it('shows an unavailable connected model as a status without adding a reply', () => {
    const items = [
      item('input1', 'user_message', { text: '分析这份需求', inputSeq: 1 }),
      item('model1', 'call', {
        runId: 'r1',
        sourceInputSeq: 1,
        tool: 'model.generate',
        status: 'failed',
        modelName: 'DeepSeek-V3.2',
        enterpriseProvided: true
      }),
      item('run1', 'notice', {
        runId: 'r1',
        sourceInputSeq: 1,
        lastEventType: 'run.settled',
        modelMessageProjection: true,
        status: 'failed',
        failure: { code: 'connected_model_unavailable', message: 'connected_model_unavailable' }
      })
    ];
    render(<SessionTimeline state={stateWith(items)} draft={false} onSurfaceApplied={vi.fn()} />);
    const turn = screen.getByRole('article', { name: 'KeeCo 的回复' });
    const status = within(turn).getByRole('status');
    expect(status.textContent).toBe(
      '所选企业模型当前不可用。请查看企业资源与授权，或选择其他模型。'
    );
    expect(turn.textContent).toBe(status.textContent);
    expect(turn.querySelector('button, details')).toBeNull();
  });

  it.each([
    [
      'model_dlp_input_denied',
      'Model content policy denied the input',
      '本次输入未通过所用模型资源的内容检查，尚未发送给模型。'
    ],
    [
      'model_dlp_output_denied',
      'Model content policy denied the output',
      '模型响应未通过内容检查，未展示或作为后续工具输入。'
    ],
    [
      'model_dlp_transport_unsupported',
      'Model content policy requires inspectable text input and output',
      '所用模型资源启用了内容检查，当前音频或媒体通道尚不能完成该检查，已拒绝本次调用。'
    ],
    [
      'model_dlp_policy_unavailable',
      'Model content policy unavailable',
      '无法读取所用模型资源的内容规则，已暂停本次调用。请稍后重试。'
    ]
  ])(
    'explains the content-policy failure without suggesting bypass (%s)',
    (code, message, text) => {
      const rows = [
        item('run1', 'notice', {
          runId: 'r1',
          lastEventType: 'run.settled',
          status: 'failed',
          failure: { code: 'model_unavailable', message }
        })
      ];
      render(<SessionTimeline state={stateWith(rows)} draft={false} onSurfaceApplied={vi.fn()} />);
      expect(screen.getByText(text)).toBeTruthy();
      expect(screen.queryByText(/在下方换个模型/)).toBeNull();
      expect(code).toContain('model_dlp_');
    }
  );

  it.each([
    [
      { code: 'bridge_settled_failed', message: 'provider_authentication_failed' },
      '模型服务认证失败'
    ],
    [{ code: 'provider_authentication_failed' }, '模型服务认证失败'],
    [{ code: 'model provider HTTP 401' }, '模型服务认证失败'],
    [{ code: 'model_unavailable', message: 'model provider HTTP 401' }, '模型服务认证失败'],
    [{ code: 'bridge_settled_failed', message: '模型服务额度不足。' }, '模型服务额度不足'],
    [{ code: 'provider_quota_exceeded' }, '模型服务额度不足'],
    [{ code: 'provider_http_error', message: 'model provider HTTP 429' }, '模型服务限流'],
    [
      { code: 'bridge_settled_failed', message: 'model provider HTTP 400' },
      '模型服务拒绝了请求（HTTP 400）'
    ],
    [
      { code: 'provider_http_error', message: 'model provider HTTP 400 (1210)' },
      '模型请求参数有误（HTTP 400，服务代码 1210）'
    ]
  ])('shows the specific model error for live and historical failures (%j)', (failure, reason) => {
    const items = [
      item('run1', 'notice', {
        runId: 'r1',
        lastEventType: 'run.settled',
        status: 'failed',
        failure
      })
    ];
    render(<SessionTimeline state={stateWith(items)} draft={false} onSurfaceApplied={vi.fn()} />);
    expect(screen.getAllByRole('status')).toHaveLength(1);
    expect(screen.getByRole('status').textContent).toBe(reason);
    expect(screen.queryByText(/复制问题信息|查看详情/)).toBeNull();
  });

  it('explains when a reply reached the output limit', () => {
    const rows = [
      item('run1', 'notice', {
        runId: 'r1',
        lastEventType: 'run.settled',
        status: 'failed',
        failure: { code: 'bridge_settled_failed', message: 'provider_truncated' }
      })
    ];
    render(<SessionTimeline state={stateWith(rows)} draft={false} onSurfaceApplied={vi.fn()} />);
    expect(screen.getByText('模型输出达到长度上限，回复不完整。')).toBeTruthy();
  });

  it('shows a later review on the original action without treating a release as success', () => {
    const state = stateWith([
      item('request', 'user_message', { text: '提交操作', inputSeq: 1 }),
      item('post', 'call', {
        runId: 'r1',
        callId: 'tool:post',
        sourceInputSeq: 1,
        tool: 'counter.post',
        status: 'external-unknown'
      }),
      item('run:r1', 'notice', {
        runId: 'r1',
        sourceInputSeq: 1,
        lastEventType: 'run.settled',
        status: 'failed',
        failure: { code: 'unknown_side_effect', message: 'internal diagnostic' }
      })
    ]);
    const rows = (decision?: 'applied' | 'released') => (
      <SessionTimeline
        state={state}
        operationReviews={{
          operations: [],
          reviewed: decision ? [{ runId: 'r1', callId: 'tool:post', state: decision }] : []
        }}
        draft={false}
        onSurfaceApplied={vi.fn()}
      />
    );
    const { rerender } = render(rows());
    expect(screen.getByText(/有一项操作的结果未确认/)).toBeTruthy();
    rerender(rows('released'));
    expect(screen.getAllByText('已允许另发，原结果仍不确定').length).toBeGreaterThan(0);
    expect(screen.queryByText('结果待核对')).toBeNull();
    rerender(rows('applied'));
    expect(screen.getAllByText('已核对，原操作已生效').length).toBeGreaterThan(0);
    expect(screen.queryByText(/有一项操作的结果未确认/)).toBeNull();
    expect(screen.queryByText(/internal diagnostic/)).toBeNull();
  });

  it('keeps partial work and reports the settlement independently of previous browser reads', () => {
    const rows = [
      item('request', 'user_message', { text: '检查招聘职位', inputSeq: 1 }),
      item('read', 'call', {
        runId: 'r1',
        callId: 'read',
        sourceInputSeq: 1,
        tool: 'browser.read',
        status: 'succeeded',
        receipt: { output: { text: '网页正文' } }
      }),
      item('partial', 'agent_message', { runId: 'r1', sourceInputSeq: 1, text: '已完成初步检查。' })
    ];
    const renderRows = (message: string) => (
      <SessionTimeline
        state={stateWith([
          ...rows,
          item('run:r1', 'notice', {
            runId: 'r1',
            sourceInputSeq: 1,
            lastEventType: 'run.settled',
            status: 'failed',
            failure: { code: 'recovery_unavailable', message }
          })
        ])}
        draft={false}
        onSurfaceApplied={vi.fn()}
      />
    );
    const { rerender } = render(renderRows('private recovery diagnostic'));
    expect(screen.getByRole('status').textContent).toBe('本次任务未能恢复。你可以在当前会话继续。');
    expect(screen.getByText('已完成初步检查。')).toBeTruthy();
    expect(screen.queryByText('已读取的网页内容已保留。')).toBeNull();
    expect(screen.queryByRole('button', { name: '基于已读内容继续' })).toBeNull();
    const summary = screen.getByText('问题详情');
    const details = summary.closest('details')!;
    expect(details.open).toBe(false);
    fireEvent.click(summary);
    expect(details.open).toBe(true);
    expect(details.textContent).toContain('错误标识：recovery_unavailable');
    expect(details.textContent).toContain('运行 ID：r1');
    expect(details.textContent).not.toContain('private recovery diagnostic');
    expect(within(details).getByRole('button', { name: '复制问题信息' })).toBeTruthy();
    rerender(
      renderRows(
        'settlement_unavailable: run r1 settlement blocked (external-unknown); awaiting durable convergence'
      )
    );
    expect(screen.getByRole('status').textContent).toBe(
      '有一项操作的结果未确认。请先核对操作结果，再决定是否重试。'
    );
  });

  it('keeps the partial reply above a single error card without altering the stored reply', () => {
    const partial = item('message:r1:c1', 'agent_message', {
      runId: 'r1',
      callId: 'c1',
      text: '已返回的正文',
      reasoning: '已保存的说明',
      status: 'failed',
      interrupted: true,
      lastEventType: 'agent.message.interrupted'
    });
    const settlement = item('run:r1', 'agent_message', {
      runId: 'r1',
      status: 'failed',
      lastEventType: 'run.settled',
      failure: { code: 'model_unavailable', message: 'model provider timed out after 120000ms' }
    });
    const before = JSON.stringify([partial, settlement]);
    render(
      <SessionTimeline
        state={stateWith([partial, settlement])}
        draft={false}
        onSurfaceApplied={vi.fn()}
      />
    );
    expect(screen.getByText('已返回的正文')).toBeTruthy();
    expect(screen.queryByText('回复中断，以上为部分内容。')).toBeNull();
    const error = screen.getByRole('status');
    expect(error.textContent).toBe('模型服务响应超时');
    expect(
      screen.getByText('已返回的正文').compareDocumentPosition(error) &
        Node.DOCUMENT_POSITION_FOLLOWING
    ).toBeTruthy();
    expect(JSON.stringify([partial, settlement])).toBe(before);
  });
  it('keeps the published summary above the error after a reasoning-only interruption', () => {
    const state = stateWith([
      item('input:i3', 'user_message', { text: '研究 Agent OS', inputSeq: 3 }),
      item('message:r1:c1', 'agent_message', {
        runId: 'r1',
        callId: 'c1',
        sourceInputSeq: 3,
        reasoning: 'Provider continuity',
        reasoningSummary: '已核对两份资料。',
        status: 'failed',
        interrupted: true,
        lastEventType: 'agent.message.interrupted'
      }),
      item('run:r1', 'notice', {
        runId: 'r1',
        sourceInputSeq: 3,
        status: 'failed',
        lastEventType: 'run.settled',
        failure: { code: 'provider_stream_interrupted' }
      })
    ]);
    render(<SessionTimeline state={state} draft={false} onSurfaceApplied={vi.fn()} />);
    expect(screen.getByRole('status').textContent).toBe('模型输出中断');
    const reasoning = screen.getByRole('button', { name: '思考' });
    expect(reasoning.textContent).toContain('已核对两份资料。');
    fireEvent.click(reasoning);
    expect(screen.getByText('已核对两份资料。')).toBeTruthy();
    expect(screen.queryByText('Provider continuity')).toBeNull();
  });
  it.each([
    [
      'provider_empty_completion',
      'model provider finished without an answer or tool call',
      '模型没有返回内容'
    ],
    [undefined, 'model provider response carried no message', '模型服务响应格式异常'],
    [
      'provider_invalid_response',
      'model provider response carried no message',
      '模型服务响应格式异常'
    ],
    [
      'provider_stream_interrupted',
      'model provider stream ended before the completion finished',
      '模型输出中断'
    ]
  ])('shows the error for a reasoning-only model failure (%s)', (code, message, reason) => {
    const state = stateWith([
      item('input:i3', 'user_message', { text: '研究 Agent OS', inputSeq: 3 }),
      item('message:r1:c1', 'agent_message', {
        runId: 'r1',
        callId: 'c1',
        sourceInputSeq: 3,
        reasoning: '材料已足够支撑分析。',
        status: 'failed',
        interrupted: true,
        lastEventType: 'agent.message.interrupted'
      }),
      item('run:r1', 'agent_message', {
        runId: 'r1',
        sourceInputSeq: 3,
        status: 'failed',
        lastEventType: 'run.settled',
        failure: { ...(code ? { code } : {}), message }
      })
    ]);
    render(
      <SessionTimeline
        state={state}
        draft={false}
        onSurfaceApplied={vi.fn()}
        onBranch={vi.fn()}
        onRestore={vi.fn()}
      />
    );
    expect(screen.getByRole('status').textContent).toBe(reason);
    expect(screen.queryByText(message)).toBeNull();
    expect(screen.queryByRole('group', { name: '回复操作' })).toBeNull();
    expect(screen.queryByRole('button', { name: '从这里分支' })).toBeNull();
    expect(screen.getByRole('button', { name: '回到此检查点' })).toBeTruthy();
  });
  it.each(['full', 'assistant'] as const)(
    'shows a safe failure status when a run settles without a public explanation (%s)',
    (presentation) => {
      const steps = [
        item('request', 'user_message', { text: '审阅发布文档', inputSeq: 1 }),
        item('thought', 'agent_message', {
          runId: 'r1',
          sourceInputSeq: 1,
          reasoningSummary: '正在比对项目资料。'
        }),
        item('search', 'call', { runId: 'r1', tool: 'workspace.files.search', status: 'failed' }),
        item('plan', 'plan', { runId: 'r1', steps: [{ text: '阅读发布文档', status: 'pending' }] })
      ];
      const props = { presentation, draft: false, onSurfaceApplied: vi.fn() };
      const view = render(
        <SessionTimeline
          {...props}
          state={stateWith(steps, {
            liveRun: { runId: 'r1', status: 'running' },
            session: { ...detail.session, mainRunId: 'r1' }
          })}
        />
      );
      expect(screen.queryByText('这次回复未完成')).toBeNull();
      const state = stateWith([
        ...steps,
        item('settled', 'notice', {
          runId: 'r1',
          lastEventType: 'run.settled',
          status: 'failed',
          failure: { code: 'bridge_settled_failed', message: 'Internal execution diagnostic' }
        })
      ]);
      view.rerender(<SessionTimeline {...props} state={state} />);
      const turn = screen.getByRole('article', { name: 'KeeCo 的回复' });
      expect(within(turn).getByRole('status').textContent).toBe('这次回复未完成');
      expect(turn.textContent).not.toContain('Internal execution diagnostic');
      expect(turn.querySelector('button, details')).toBeNull();
    }
  );
  it('keeps partial output and the recorded stop while hiding unknown diagnostic text', () => {
    const state = stateWith([
      item('message:r1:c1', 'agent_message', { runId: 'r1', callId: 'c1', text: '原有部分内容' }),
      item('run:r1', 'agent_message', {
        runId: 'r1',
        status: 'failed',
        lastEventType: 'run.settled',
        failure: { message: '实际文件读取被拒绝' }
      }),
      item('message:r2:c2', 'agent_message', { runId: 'r2', callId: 'c2', text: '停止前正文' }),
      item('run:r2', 'agent_message', {
        runId: 'r2',
        status: 'canceled',
        lastEventType: 'run.settled'
      })
    ]);
    render(<SessionTimeline state={state} draft={false} onSurfaceApplied={vi.fn()} />);
    expect(screen.queryByText('实际文件读取被拒绝')).toBeNull();
    expect(screen.getByText('这次回复未完成')).toBeTruthy();
    expect(screen.getByText('原有部分内容')).toBeTruthy();
    expect(screen.getByText('停止前正文')).toBeTruthy();
    expect(screen.getByText('已停止。')).toBeTruthy();
  });
  it('collapses the interrupted and stopped flags into one partial-content flag', () => {
    render(
      <SessionTimeline
        state={stateWith([
          item('message:r1:c1', 'agent_message', {
            runId: 'r1',
            callId: 'c1',
            text: '停止前正文',
            status: 'canceled',
            interrupted: true,
            externalActivity: { provider: 'codex', evidence: 'external-agent-reported' }
          }),
          item('run:r1', 'agent_message', {
            runId: 'r1',
            status: 'canceled',
            lastEventType: 'run.settled'
          })
        ])}
        draft={false}
        onSurfaceApplied={vi.fn()}
      />
    );
    expect(screen.getByText('已停止。')).toBeTruthy();
    expect(screen.getAllByText('已停止，以上为部分内容。')).toHaveLength(1);
    expect(screen.queryByText('回复中断，以上为部分内容。')).toBeNull();
  });
  it('keeps the stop flag on an external activity message with no content', () => {
    render(
      <SessionTimeline
        state={stateWith([
          item('message:r1:c1', 'agent_message', {
            runId: 'r1',
            callId: 'c1',
            status: 'cancelled',
            interrupted: true,
            externalActivity: { provider: 'codex', evidence: 'external-agent-reported' }
          }),
          item('run:r1', 'agent_message', {
            runId: 'r1',
            status: 'cancelled',
            lastEventType: 'run.settled'
          })
        ])}
        draft={false}
        onSurfaceApplied={vi.fn()}
      />
    );
    expect(screen.getByText('已停止。')).toBeTruthy();
    expect(screen.getAllByText('已停止，以上为部分内容。')).toHaveLength(1);
  });
  it('shows the round row stop notice for the cancelled spelling', () => {
    render(
      <SessionTimeline
        state={stateWith([
          item('run:r1', 'notice', {
            runId: 'r1',
            status: 'cancelled',
            modelMessageProjection: true
          })
        ])}
        draft={false}
        onSurfaceApplied={vi.fn()}
      />
    );
    expect(screen.getByText('已停止。')).toBeTruthy();
  });
  it.each(['full', 'assistant'] as const)(
    'keeps completed work and files above one failure card, including steps under a failed parent (%s)',
    async (presentation) => {
      vi.spyOn(sessionApi, 'describeSessionResource').mockResolvedValue({
        name: '目录.txt',
        contentLength: 64,
        digest: 'sha256:directory'
      });
      const rows = [
        item('request', 'user_message', { text: '审阅发布文档', inputSeq: 1 }),
        item('parent', 'call', { runId: 'r1', tool: 'workspace.files.search', status: 'failed' }),
        {
          ...item('child', 'call', {
            runId: 'r1',
            tool: 'capabilities.search',
            status: 'succeeded'
          }),
          parentItemId: 'parent'
        },
        item('load', 'call', {
          runId: 'r1',
          lastEventType: 'plugin.applied',
          title: '载入插件 知识订阅'
        }),
        item('intermediate', 'agent_message', {
          runId: 'r1',
          text: '已整理目录。',
          phase: 'commentary'
        }),
        item('file', 'artifact_version', {
          runId: 'r1',
          resourceId: 'directory',
          versionRef: 'v1'
        }),
        item('settled', 'agent_message', {
          runId: 'r1',
          lastEventType: 'run.settled',
          status: 'failed',
          failure: { code: 'provider_stream_interrupted' }
        })
      ];
      render(
        <SessionTimeline
          state={stateWith(rows)}
          presentation={presentation}
          draft={false}
          onSurfaceApplied={vi.fn()}
          onOpenArtifact={vi.fn()}
        />
      );
      const turn = screen.getByRole('article', { name: 'KeeCo 的回复' });
      const progress = within(turn).getByRole('button', { name: '查看可用能力，已完成' });
      expect(progress.getAttribute('aria-expanded')).toBe('false');
      expect(turn.querySelectorAll('[data-process-item-id="child"]')).toHaveLength(1);
      expect(turn.querySelector('[data-process-item-id="parent"]')).toBeNull();
      // The plugin's row is its tag: the mark and the plugin's name, without the verb of its title.
      const plugin = within(turn).getByText('知识订阅');
      const message = within(turn).getByText('已整理目录。');
      const file = await within(turn).findByRole('button', { name: /目录\.txt/ });
      const failure = within(turn).getByRole('status');
      expect(failure.textContent).toBe('模型输出中断');
      const order = [progress, plugin, message, file, failure];
      for (const [index, element] of order.slice(1).entries()) {
        expect(
          order[index]!.compareDocumentPosition(element) & Node.DOCUMENT_POSITION_FOLLOWING
        ).toBeTruthy();
      }
    }
  );
  it('refreshes the recorded reason when a settled failure notice is revised', () => {
    const failure = (code: string) =>
      item('settled', 'notice', {
        runId: 'r1',
        status: 'failed',
        lastEventType: 'run.settled',
        failure: { code }
      });
    const state = stateWith([
      item('request', 'user_message', { inputSeq: 1, text: '处理文件' }),
      item('step', 'call', { runId: 'r1', tool: 'workspace.files.read', status: 'succeeded' }),
      failure('provider_stream_interrupted'),
      item('next', 'user_message', { inputSeq: 2, text: '继续' })
    ]);
    const props = { draft: false, onSurfaceApplied: vi.fn() };
    const view = render(<SessionTimeline state={state} {...props} />);
    expect(screen.getByText('模型输出中断')).toBeTruthy();
    const revised = sessionViewReducer(state, {
      type: 'itemsLoaded',
      items: [{ ...failure('provider_quota_exceeded'), revision: 2 }]
    });
    view.rerender(<SessionTimeline state={revised} {...props} />);
    expect(screen.getByText('模型服务额度不足')).toBeTruthy();
    expect(screen.queryByText('模型输出中断')).toBeNull();
  });
  it.each([
    ['steer_not_supported', '当前执行流程无法在运行中接收补充。请将这条消息排入下一轮。'],
    [
      'plugin_operation_revoked',
      '所选插件或操作已不可用。请在输入框的 / 菜单打开「插件」，检查会话组合后重新发送。'
    ],
    ['skill_revoked', '所选技能当前不可用。请从技能目录重新选择后发送。'],
    ['delivery_attempt_5:missing_service', '服务暂时不可用，请稍后重试'],
    ['private diagnostic', '该输入未被接纳']
  ])('presents a recorded refusal %s without exposing its diagnostics', (reason, message) => {
    render(
      <SessionTimeline
        state={stateWith([
          item('user', 'user_message', {
            text: '补充来源',
            rejected: true,
            reason
          })
        ])}
        draft={false}
        onSurfaceApplied={vi.fn()}
      />
    );
    expect(screen.getByText('补充来源')).toBeTruthy();
    expect(screen.getByText(message)).toBeTruthy();
    expect(screen.queryByText(reason)).toBeNull();
  });
  it('opens the latest confirmed Office save in a native local reply with no delivery service', async () => {
    const native = vi.spyOn(nativeTransport, 'hasMobileNativeCarrier').mockReturnValue(true);
    const describeResource = vi.spyOn(sessionApi, 'describeSessionResource').mockResolvedValue({
      name: '发布清单.xlsx',
      contentLength: 128 * 1024,
      digest: 'sha256:' + 'a'.repeat(64)
    });
    const auth: AuthContextValue = {
      status: 'authenticated',
      user: { kind: 'local-owner', id: 'owner', name: '', email: '', roles: [] },
      login: vi.fn(),
      activateLogin: vi.fn(),
      completeExternalLogin: vi.fn(),
      refreshUser: vi.fn(),
      logout: vi.fn()
    };
    const call = (operation: string, documentId: string, version: number, isError = false) =>
      item('native-call:r1:tool:' + operation, 'call', {
        runId: 'r1',
        answeringInputSeq: 1,
        tool: 'office.use',
        status: 'succeeded',
        detail: JSON.stringify({
          parameters: JSON.stringify({ operation }),
          output: JSON.stringify({
            isError,
            value: {
              documentId,
              version,
              sourceName: '周报' + version + '.docx',
              digest: 'a'.repeat(64)
            }
          })
        })
      });
    const history = [
      item('input', 'user_message', { inputSeq: 1, text: '写周报' }),
      call('create', 'report', 1),
      call('transact', 'report', 2),
      call('inspect', 'read', 3),
      call('render', 'report', 5),
      call('confirm', 'failed', 4, true),
      item('reply', 'agent_message', { runId: 'r1', answeringInputSeq: 1, text: '写好了' }),
      item('settled', 'notice', { runId: 'r1', lastEventType: 'run.settled', status: 'succeeded' })
    ];
    const saved = stateWith(history);
    function Preview() {
      const office = useOfficePreview();
      return office.officePreviewOpen ? <output>{office.officeFile?.documentId}</output> : null;
    }
    const timeline = (state = saved) => (
      <AuthContext.Provider value={auth}>
        <OfficePreviewProvider>
          <SessionConversationPane desktop={false} onMobileActions={vi.fn()}>
            <SessionTimeline state={state} draft={false} onSurfaceApplied={vi.fn()} />
          </SessionConversationPane>
          <Preview />
        </OfficePreviewProvider>
      </AuthContext.Provider>
    );
    const view = render(timeline());
    const files = screen.getByRole('list', { name: '文件' });
    expect(within(files).getAllByRole('button')).toHaveLength(1);
    expect(within(files).getByText('Word 文档')).toBeTruthy();
    expect(files.querySelector('[data-file-format="word"]')).toBeTruthy();
    fireEvent.click(within(files).getByRole('button', { name: '打开文件 周报2.docx' }));
    expect(await screen.findByText('report', { selector: 'output' })).toBeTruthy();
    expect(describeResource).not.toHaveBeenCalled();
    view.rerender(
      timeline(
        stateWith([
          ...history.slice(0, -2),
          item('more', 'user_message', { inputSeq: 2, text: '再核对一遍' }),
          item('checked', 'agent_message', {
            runId: 'r1',
            answeringInputSeq: 2,
            text: '核对完成。'
          }),
          history.at(-1)!
        ])
      )
    );
    expect(
      within(screen.getByText('核对完成。').closest('article')!).getByText('周报2.docx')
    ).toBeTruthy();
    view.rerender(timeline({ ...saved, connection: 'revoked' }));
    expect(screen.queryByRole('list', { name: '文件' })).toBeNull();
    view.rerender(timeline({ ...saved, role: 'viewer' }));
    expect(screen.queryByRole('list', { name: '文件' })).toBeNull();
    view.rerender(
      timeline({
        ...saved,
        session: { ...detail.session, remoteAccess: { deviceId: 'peer', actions: ['read'] } }
      })
    );
    expect(screen.queryByRole('list', { name: '文件' })).toBeNull();
    view.rerender(
      timeline(
        stateWith([
          ...history,
          item('resource:removed', 'resource_notice', {
            resourceId: 'document:report',
            relation: 'artifact_delivery',
            lastEventType: 'resource.unlinked'
          })
        ])
      )
    );
    expect(screen.queryByRole('list', { name: '文件' })).toBeNull();
    view.rerender(
      timeline(
        stateWith([
          ...history,
          item('published', 'artifact_version', {
            runId: 'r1',
            answeringInputSeq: 1,
            resourceId: 'document:report',
            versionRef: 'v2'
          })
        ])
      )
    );
    expect(await screen.findByText('发布清单.xlsx')).toBeTruthy();
    expect(screen.getByText('电子表格 · 128 KB')).toBeTruthy();
    expect(screen.queryByRole('button', { name: '打开文件 周报2.docx' })).toBeNull();
    native.mockReturnValue(false);
    view.rerender(timeline());
    expect(screen.queryByRole('list', { name: '文件' })).toBeNull();
  });
  it('shows one named file card that opens the version in the artifact panel', async () => {
    vi.spyOn(sessionApi, 'describeSessionResource').mockResolvedValue({
      name: '工作流文档.docx',
      contentLength: 4269,
      digest: 'sha256:private-hash',
      documentId: 'private-doc-id'
    });
    const download = vi.spyOn(sessionApi, 'downloadSessionResource').mockResolvedValue();
    const onOpenArtifact = vi.fn();
    const payload = {
      resourceId: 'document:private-doc-id',
      versionRef: 'v1',
      digest: 'sha256:private-hash'
    };
    render(
      <SessionTimeline
        state={stateWith([
          item('link-private', 'resource_notice', payload),
          item('artifact-private', 'artifact_version', payload)
        ])}
        draft={false}
        onSurfaceApplied={vi.fn()}
        onOpenArtifact={onOpenArtifact}
      />
    );
    const card = await screen.findByRole('button', { name: /工作流文档\.docx/ });
    expect(card.textContent).toContain('Word 文档');
    expect(card.textContent).not.toContain('版本');
    expect(screen.queryByText(/private-doc-id|sha256:|private-hash|已加入会话/)).toBeNull();
    expect(screen.queryByRole('button', { name: '下载' })).toBeNull();
    fireEvent.click(card);
    expect(onOpenArtifact).toHaveBeenCalledWith('document:private-doc-id', 'v1');
    expect(download).not.toHaveBeenCalled();
  });
  it('reconciles authorized files with paged replies, including legacy notices and missing process', async () => {
    vi.spyOn(sessionApi, 'describeSessionResource').mockImplementation(async (_session, id) => ({
      name: id + '.md',
      contentLength: 20,
      digest: 'sha256:d'
    }));
    const open = vi.fn();
    const linked = (resourceId: string, sourceRef: string, answeringInputSeq?: number) => ({
      linkId: resourceId,
      sessionId: 's1',
      relation: 'artifact_delivery' as const,
      resourceId,
      versionRef: 'v1',
      sourceRef,
      audience: 'members' as const,
      linkedAt: '2026-12-01T00:00:00.000Z',
      unlinkedAt: null,
      ...(answeringInputSeq ? { answeringInputSeq } : {})
    });
    const files = [
      linked('early', 'call:early-write'),
      linked('attached', 'message:reply'),
      linked('notice', 'call:plugin', 3),
      linked('unplaced', 'archive'),
      linked('raw', 'call:hidden'),
      { ...linked('other', 'archive'), sessionId: 'other' }
    ];
    const recent = [
      item('q3', 'user_message', { text: '最近问题', inputSeq: 3 }),
      item('reply', 'agent_message', { text: '最近回复', runId: 'r3', answeringInputSeq: 3 }),
      item('notice-one', 'resource_notice', { ...files[2] }),
      item('raw-file', 'artifact_version', { resourceId: 'raw', versionRef: 'v1' })
    ];
    const viewState = (older: boolean) => {
      const state = stateWith(
        older
          ? [
              item('q1', 'user_message', { text: '较早问题', inputSeq: 1 }),
              item('call:early-write', 'call', {
                runId: 'r1',
                answeringInputSeq: 1,
                tool: 'workspace.files.write',
                status: 'succeeded'
              }),
              item('r1-answer', 'agent_message', {
                runId: 'r1',
                answeringInputSeq: 1,
                text: '较早回复'
              }),
              ...recent
            ]
          : recent
      );
      const raw = { ...state.items['raw-file']! };
      delete raw.process;
      return { ...state, items: { ...state.items, 'raw-file': raw } };
    };
    const timeline = (older: boolean, deliveries?: typeof files) => (
      <SessionTimeline
        draft={false}
        state={viewState(older)}
        deliveries={deliveries}
        onSurfaceApplied={vi.fn()}
        onOpenArtifact={open}
      />
    );
    const view = render(timeline(false));
    expect(await screen.findByRole('button', { name: /notice.md/ })).toBeTruthy();
    expect(await screen.findByRole('button', { name: /raw.md/ })).toBeTruthy();
    view.rerender(timeline(false, files));
    const recentRound = () => screen.getByText('最近问题').closest<HTMLElement>('.sess-round')!;
    expect(await within(recentRound()).findByRole('button', { name: /attached.md/ })).toBeTruthy();
    expect(screen.getAllByRole('button', { name: /raw.md/ })).toHaveLength(1);
    expect(screen.queryByRole('button', { name: /other.md/ })).toBeNull();
    const fallback = () => screen.getByRole('heading', { name: '会话文件' }).parentElement!;
    expect(await within(fallback()).findByRole('button', { name: /early.md/ })).toBeTruthy();
    view.rerender(timeline(true, files));
    const earlier = screen.getByText('较早问题').closest<HTMLElement>('.sess-round')!;
    fireEvent.click(await within(earlier).findByRole('button', { name: /early.md/ }));
    expect(open).toHaveBeenCalledWith('early', 'v1');
    expect(within(fallback()).queryByRole('button', { name: /early.md/ })).toBeNull();
    view.rerender(timeline(true, []));
    expect(
      screen.queryByRole('button', { name: /early.md|attached.md|notice.md|raw.md|unplaced.md/ })
    ).toBeNull();
  });
  it.each(['succeeded', 'failed'] as const)(
    'opens the delivered Office revision from a partial round with a %s export',
    async (status) => {
      const name = '项目概要设计.docx',
        resourceId = 'document:exported';
      const digest = 'a'.repeat(64);
      const links = Array.from({ length: 5 }, (_, i) => ({
        linkId: 'link-' + i,
        sessionId: 's1',
        relation: 'artifact_delivery' as const,
        resourceId,
        versionRef: 'v' + (i + 1),
        sourceRef: 'call:native:older-' + i,
        ...(status === 'failed' ? { answeringInputSeq: 1, sourceInputSeq: 1 } : {}),
        audience: 'members' as const,
        linkedAt: '2026-12-01T00:00:00.000Z',
        unlinkedAt: null
      }));
      vi.spyOn(sessionApi, 'describeSessionResource').mockResolvedValue({
        name,
        contentLength: 100,
        digest
      });
      const open = vi.fn();
      render(
        <SessionTimeline
          state={stateWith([
            item('export', 'call', {
              runId: 'r2',
              answeringInputSeq: 1,
              tool: 'office.export',
              status,
              receipt: {
                output: {
                  isError: status === 'failed',
                  value: {
                    documentId: 'exported',
                    version: 5,
                    digest,
                    attachmentId: 'opaque-export'
                  }
                }
              }
            }),
            item('answer', 'agent_message', {
              runId: 'r2',
              answeringInputSeq: 1,
              text: '概要设计已整理。'
            }),
            item('next', 'user_message', { inputSeq: 3, text: '下一轮' })
          ])}
          hasOlder
          deliveries={links}
          draft={false}
          onSurfaceApplied={vi.fn()}
          onOpenArtifact={open}
        />
      );
      const round = screen.getByText('概要设计已整理。').closest<HTMLElement>('.sess-round')!;
      const card = await within(round).findByRole('button', { name: new RegExp(name) });
      expect(screen.getAllByRole('button', { name: new RegExp(name) })).toEqual([card]);
      fireEvent.click(card);
      expect(open).toHaveBeenCalledWith(resourceId, 'v5');
    }
  );
  it('carries the saved project revision when opening a file from the answer or files section', () => {
    const path = 'docs/拆分设计方案.md';
    const saved = {
      path,
      version: 2,
      digest: 'sha256:' + 'a'.repeat(64),
      sizeBytes: 32,
      updatedAt: '2026-11-27T00:00:00Z',
      lifecycle: 'alive' as const
    };
    const openProjectFile = vi.fn();
    const project = {
      openProjectFile,
      openGit: vi.fn(),
      openEnvironment: vi.fn()
    };
    const call = (tool: string, file: typeof saved, status = 'succeeded') => ({
      runId: 'r1',
      tool,
      status,
      receipt: { output: { isError: false, value: { file } } }
    });
    const state = stateWith(
      [
        item('request', 'user_message', { text: '写方案' }),
        item('write', 'call', call('workspace.files.write', { ...saved, version: 1 })),
        item('edit', 'call', call('workspace.files.edit', saved)),
        item(
          'failed',
          'call',
          call('workspace.files.write', { ...saved, path: '失败.md' }, 'failed')
        ),
        item('read', 'call', call('workspace.files.read', { ...saved, path: '只读.md' })),
        item('answer', 'agent_message', {
          runId: 'r1',
          phase: 'final_answer',
          text: `方案已写入 \`${path}\`。另有 \`只在正文出现.md\`。\n\n[\`${path}\`](https://example.org)\n\n\`\`\`\n${path}\n\`\`\``
        }),
        item('settled', 'notice', {
          runId: 'r1',
          status: 'succeeded',
          lastEventType: 'run.settled'
        })
      ],
      { session: { ...detail.session, projectId: 'project-1' } }
    );
    const openFile = () => false;
    const onSurfaceApplied = vi.fn();
    const timeline = (current: typeof state) => (
      <FileOpenProvider openFile={openFile} project={project}>
        <SessionTimeline
          state={current}
          presentation="assistant"
          draft={false}
          onSurfaceApplied={onSurfaceApplied}
        />
      </FileOpenProvider>
    );
    const view = render(timeline(state));
    const files = screen.getByRole('list', { name: '文件' });
    const card = within(files).getByRole('button', { name: `打开文件 ${path}` });
    expect(within(files).getAllByRole('button')).toHaveLength(1);
    expect(screen.getByRole('link', { name: path })).toBeTruthy();
    expect(screen.queryByRole('button', { name: /只在正文出现|失败\.md|只读\.md/ })).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: path }));
    fireEvent.click(card);
    const options = { preview: true, revision: { version: 2, digest: 'a'.repeat(64) } };
    expect(openProjectFile.mock.calls).toEqual([
      ['project-1', path, options],
      ['project-1', path, options]
    ]);
    view.rerender(timeline({ ...state, session: { ...detail.session, projectId: 'project-2' } }));
    fireEvent.click(screen.getByRole('button', { name: `打开文件 ${path}` }));
    expect(openProjectFile).toHaveBeenLastCalledWith('project-2', path, options);
    const openRemote = vi.fn();
    const target = {
      sessionId: '01900000-0000-7000-8000-000000000001',
      deviceId: '01900000-0000-7000-8000-000000000002',
      pairingId: '01900000-0000-7000-8000-000000000003',
      grantId: '01900000-0000-7000-8000-000000000004'
    };
    view.rerender(
      <MemoryRouter initialEntries={[remoteSessionLink(target)]}>
        <Routes>
          <Route
            path="/session/:sessionId"
            element={
              <SessionAccessProvider>
                <SessionTimeline
                  state={state}
                  deliveries={[]}
                  draft={false}
                  onSurfaceApplied={onSurfaceApplied}
                  onOpenArtifact={openRemote}
                />
              </SessionAccessProvider>
            }
          />
        </Routes>
      </MemoryRouter>
    );
    fireEvent.click(screen.getByRole('button', { name: '打开文件 ' + path }));
    expect(openRemote).toHaveBeenLastCalledWith('project-file-call:edit', 'v2:' + 'a'.repeat(64));
  });
  it.each(['desktop', 'peer'] as const)(
    'keeps one exact project revision per path and reply when receipts and deliveries overlap (%s)',
    (location) => {
      const path = 'docs/概要.md';
      const digest = 'b'.repeat(64);
      const versions = [1, 2, 3].map((version) => ({ path, version, digest, lifecycle: 'alive' }));
      const link = (index: number, seq: number, projectFilePath = path) => ({
        projectFilePath,
        linkId: 'call:' + index,
        sessionId: 's1',
        relation: 'artifact_delivery' as const,
        resourceId: 'project-file-call:call:' + index,
        versionRef: 'v' + index + ':' + digest,
        sourceRef: 'call:' + index,
        audience: 'members' as const,
        answeringInputSeq: seq,
        linkedAt: '2026-12-02T00:00:00.000Z',
        unlinkedAt: null
      });
      const receipt = (id: number, seq: number) =>
        item('call:' + id, 'call', {
          runId: 'r' + seq,
          answeringInputSeq: seq,
          tool: 'workspace.files.write',
          status: 'succeeded',
          receipt: { output: { isError: false, value: { file: versions[id - 1] } } }
        });
      const current = (complete: boolean) =>
        stateWith(
          [
            item('ask1', 'user_message', { text: '编写概要', inputSeq: 1 }),
            receipt(1, 1),
            ...(complete ? [receipt(2, 1)] : []),
            item('done1', 'agent_message', { text: '已编写。', answeringInputSeq: 1, runId: 'r1' }),
            item('ask2', 'user_message', { text: '修订概要', inputSeq: 2 }),
            receipt(3, 2),
            item('done2', 'agent_message', { text: '已修订。', answeringInputSeq: 2, runId: 'r2' })
          ],
          { session: { ...detail.session, projectId: 'project' } }
        );
      const target = {
        sessionId: '01900000-0000-7000-8000-000000000001',
        deviceId: '01900000-0000-7000-8000-000000000002',
        pairingId: '01900000-0000-7000-8000-000000000003',
        grantId: '01900000-0000-7000-8000-000000000004'
      };
      const projectOpen = vi.fn(),
        peerOpen = vi.fn();
      const project = { openProjectFile: projectOpen, openGit: vi.fn(), openEnvironment: vi.fn() };
      const renderTimeline = (complete: boolean) => (
        <MemoryRouter
          initialEntries={[location === 'peer' ? remoteSessionLink(target) : '/session/s1']}
        >
          <Routes>
            <Route
              path="/session/:sessionId"
              element={
                <FileOpenProvider openFile={() => false} project={project}>
                  <SessionAccessProvider>
                    <SessionTimeline
                      state={current(complete)}
                      draft={false}
                      onSurfaceApplied={vi.fn()}
                      onOpenArtifact={peerOpen}
                      deliveries={[
                        link(2, 1),
                        link(1, 1),
                        link(3, 2),
                        link(4, 1, 'archive/概要.md')
                      ]}
                    />
                  </SessionAccessProvider>
                </FileOpenProvider>
              }
            />
          </Routes>
        </MemoryRouter>
      );
      const view = render(renderTimeline(false));
      const cards = () => screen.getAllByLabelText('打开文件 ' + path, { selector: 'button' });
      for (const complete of [false, true]) {
        if (complete) view.rerender(renderTimeline(true));
        const fileCards = cards();
        expect(fileCards).toHaveLength(2);
        expect(fileCards[0]!.closest('.sess-round')?.textContent).toContain('已编写。');
        expect(fileCards[1]!.closest('.sess-round')?.textContent).toContain('已修订。');
        expect(
          screen.getAllByLabelText('打开文件 archive/概要.md', { selector: 'button' })
        ).toHaveLength(1);
        fireEvent.click(fileCards[0]!);
        fireEvent.click(fileCards[1]!);
        if (location === 'peer')
          expect(peerOpen.mock.calls.slice(-2)).toEqual([
            [link(2, 1).resourceId, link(2, 1).versionRef],
            [link(3, 2).resourceId, link(3, 2).versionRef]
          ]);
        else
          expect(projectOpen.mock.calls.slice(-2)).toEqual(
            [2, 3].map((version) => [
              'project',
              path,
              { preview: true, revision: { version, digest } }
            ])
          );
      }
    }
  );
  it.each([5, 6])(
    'shows %i files as full conversation results without a heading',
    async (count) => {
      vi.spyOn(sessionApi, 'describeSessionResource').mockResolvedValue({
        name: '交付.md',
        contentLength: 20,
        digest: 'sha256:d'
      });
      render(
        <SessionTimeline
          state={stateWith([
            item('request', 'user_message', { text: '写方案' }),
            item('answer', 'agent_message', {
              runId: 'r1',
              phase: 'final_answer',
              text: '方案已写好。'
            }),
            ...Array.from({ length: count }, (_, i) =>
              item(`file-${i}`, 'artifact_version', {
                runId: 'r1',
                resourceId: `resource-${i}`,
                versionRef: 'v1'
              })
            )
          ])}
          draft={false}
          onSurfaceApplied={vi.fn()}
          onOpenArtifact={vi.fn()}
        />
      );
      const files = screen.getByRole('list', { name: '文件' });
      expect(screen.queryByText('本轮文件')).toBeNull();
      expect(within(files).getAllByRole('listitem')).toHaveLength(count);
      expect(await within(files).findAllByRole('button', { name: /交付\.md/ })).toHaveLength(count);
      expect(files.hasAttribute('data-list')).toBe(count > 5);
    }
  );
  it('collects files once after the final reply across steers, keeping queued work separate', async () => {
    const open = vi.fn();
    vi.spyOn(sessionApi, 'describeSessionResource').mockImplementation(async (_, id) => ({
      name: id + '.docx',
      contentLength: 20,
      digest: 'sha256:d'
    }));
    const link = (
      id: string,
      versionRef: string,
      sourceRef: string,
      answeringInputSeq: number
    ) => ({
      sessionId: 's1',
      linkId: id + versionRef,
      resourceId: id,
      versionRef,
      sourceRef,
      answeringInputSeq,
      relation: 'artifact_delivery' as const,
      audience: 'members' as const,
      linkedAt: '2026-12-01T00:00:00.000Z',
      unlinkedAt: null
    });
    const first = link('周报', 'v1', 'call:write1', 1);
    const extra = link('附录', 'v1', 'call:write1', 1);
    const updated = link('周报', 'v2', 'document-version:mirror', 1);
    const next = link('周报', 'v3', 'call:next', 4);
    const steer = (inputSeq: number, text: string) =>
      item('input:' + inputSeq, 'user_message', {
        kind: 'steer',
        targetRunId: 'r1',
        inputSeq,
        text
      });
    const write = (answeringInputSeq: number) =>
      item('call:write' + answeringInputSeq, 'call', {
        runId: 'r1',
        answeringInputSeq,
        tool: 'office.use',
        status: 'succeeded'
      });
    const history = [
      item('ask', 'user_message', { text: '写周报', inputSeq: 1 }),
      write(1),
      item('file', 'artifact_version', first),
      steer(2, '补充进度')
    ];
    const props = { draft: false, onSurfaceApplied: vi.fn(), onOpenArtifact: open };
    const live = { liveRun: { runId: 'r1' } };
    const view = render(
      <SessionTimeline {...props} state={stateWith(history, live)} deliveries={[first, extra]} />
    );
    expect(screen.queryByRole('list', { name: '文件' })).toBeNull();
    const working = [...history, write(2), steer(3, '再加一节风险'), write(3)];
    view.rerender(
      <SessionTimeline
        {...props}
        state={stateWith(working, live)}
        deliveries={[first, extra, updated]}
      />
    );
    expect(screen.queryByRole('list', { name: '文件' })).toBeNull();
    const settled = [
      ...working,
      item('answer', 'agent_message', {
        runId: 'r1',
        answeringInputSeq: 3,
        text: '周报已整理好。'
      }),
      item('end', 'notice', { runId: 'r1', lastEventType: 'run.settled', status: 'succeeded' })
    ];
    const deliveries = [first, extra, updated];
    view.rerender(
      <SessionTimeline {...props} state={stateWith(settled, live)} deliveries={deliveries} />
    );
    expect(screen.getByRole('list', { name: '文件' })).toBeTruthy();
    const saved = stateWith([
      ...settled,
      item('queued', 'user_message', {
        kind: 'queue',
        targetRunId: 'r1',
        inputSeq: 4,
        text: '修改周报'
      }),
      item('next', 'agent_message', { runId: 'r2', answeringInputSeq: 4, text: '修改完成。' })
    ]);
    view.rerender(<SessionTimeline {...props} state={saved} deliveries={[...deliveries, next]} />);
    const answer = screen.getByText('周报已整理好。');
    const turn = within(answer.closest('article')!);
    const card = await turn.findByRole('button', { name: /周报\.docx/ });
    expect(answer.compareDocumentPosition(card) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(turn.getByText('附录.docx')).toBeTruthy();
    expect(screen.getAllByRole('list', { name: '文件' })).toHaveLength(2);
    fireEvent.click(card);
    fireEvent.click(
      within(screen.getByText('修改完成。').closest('article')!).getByText('周报.docx')
    );
    expect(open.mock.calls).toEqual([
      ['周报', 'v2'],
      ['周报', 'v3']
    ]);
  });
  it('pins an earlier turn’s file card to its own revision', async () => {
    const onOpenArtifact = vi.fn();
    const described = vi.spyOn(sessionApi, 'describeSessionResource').mockResolvedValue({
      name: '方案.md',
      contentLength: 20,
      digest: 'sha256:d'
    });
    render(
      <SessionTimeline
        state={stateWith([
          item('u1', 'user_message', { text: '写方案', sourceInputSeq: 1 }),
          item('f1', 'artifact_version', {
            sourceInputSeq: 1,
            resourceId: 'plan',
            versionRef: 'v1'
          }),
          item('m1', 'agent_message', { runId: 'r1', sourceInputSeq: 1, text: '初稿好了。' }),
          item('u2', 'user_message', { text: '再改改', sourceInputSeq: 2 }),
          item('f2', 'artifact_version', {
            sourceInputSeq: 2,
            resourceId: 'plan',
            versionRef: 'v3'
          }),
          item('m2', 'agent_message', { runId: 'r2', sourceInputSeq: 2, text: '改好了。' })
        ])}
        draft={false}
        onSurfaceApplied={vi.fn()}
        onOpenArtifact={onOpenArtifact}
      />
    );
    expect(await screen.findAllByRole('button', { name: /方案\.md/ })).toHaveLength(2);
    expect(described).toHaveBeenCalledWith('s1', 'plan', 'v3');
    expect(described).toHaveBeenCalledWith('s1', 'plan', 'v1');
    fireEvent.click(screen.getAllByRole('button', { name: /方案\.md/ })[0]!);
    expect(onOpenArtifact).toHaveBeenCalledWith('plan', 'v1');
  });
  it('keeps the latest file of a turn after its answer, under one author', async () => {
    const described = vi.spyOn(sessionApi, 'describeSessionResource').mockResolvedValue({
      name: '报告.html',
      contentLength: 120,
      digest: 'sha256:d'
    });
    render(
      <SessionTimeline
        state={stateWith([
          item('u', 'user_message', { text: '做一份报告' }),
          item('c1', 'call', { runId: 'r1', tool: 'files.write', status: 'succeeded' }),
          item('m1', 'agent_message', { runId: 'r1', callId: 'm1', text: '先写第一版。' }),
          item('f1', 'artifact_version', { runId: 'r1', resourceId: 'report', versionRef: 'v1' }),
          item('c2', 'call', { runId: 'r1', tool: 'files.write', status: 'succeeded' }),
          item('m2', 'agent_message', { runId: 'r1', callId: 'm2', text: '报告已完成。' }),
          item('f2', 'artifact_version', { runId: 'r1', resourceId: 'report', versionRef: 'v2' }),
          item('run:r1', 'notice', {
            runId: 'r1',
            status: 'succeeded',
            lastEventType: 'run.settled',
            modelMessageProjection: true
          })
        ])}
        draft={false}
        onSurfaceApplied={vi.fn()}
        onOpenArtifact={vi.fn()}
      />
    );
    const turn = screen.getByRole('article', { name: 'KeeCo 的回复' });
    expect(screen.getAllByRole('article', { name: 'KeeCo 的回复' })).toHaveLength(1);
    expect(screen.queryByText('KeeCo')).toBeNull();
    expect(screen.getAllByRole('region', { name: '处理过程' })).toHaveLength(1);
    expect(turn.textContent).toContain('报告已完成。');
    const card = await screen.findByRole('button', { name: /报告\.html/ });
    expect(card.textContent).not.toContain('版本');
    expect(screen.getAllByRole('button', { name: /报告\.html/ })).toHaveLength(1);
    expect(described).not.toHaveBeenCalledWith('s1', 'report', 'v1');
    const process = within(turn).getByRole('region', { name: '处理过程' });
    expect(
      screen.getByText('报告已完成。').compareDocumentPosition(card) &
        Node.DOCUMENT_POSITION_FOLLOWING
    ).toBeTruthy();
    expect(
      process.compareDocumentPosition(screen.getByText('报告已完成。')) &
        Node.DOCUMENT_POSITION_FOLLOWING
    ).toBeTruthy();
  });
  it('renders a plan as a checklist with readable step states', () => {
    const items = [
      item('plan:r1', 'plan', {
        runId: 'r1',
        status: 'active',
        steps: [
          { text: '收集资料', status: 'completed' },
          { text: '撰写初稿', status: 'in_progress' },
          { text: '校对', status: 'pending' }
        ]
      })
    ];
    const props = { draft: false, onSurfaceApplied: vi.fn() };
    const view = render(<SessionTimeline {...props} state={stateWith(items)} />);
    const plan = screen.getByRole('region', { name: '计划' });
    expect(plan.textContent).toContain('1/3');
    fireEvent.click(within(plan).getByRole('button', { name: '计划' }));
    const steps = screen.getAllByRole('listitem').map((step) => step.textContent);
    expect(steps).toEqual(['已完成收集资料', '进行中撰写初稿', '待处理校对']);
    const bar = plan.querySelector('.sess-plan-summary-bar > i') as HTMLElement;
    expect(bar.style.width).toBe(`${(1 / 3) * 100}%`);
    // Appending steps lowers the done/total ratio, yet the fill holds its width.
    items[0] = item('plan:r1', 'plan', {
      runId: 'r1',
      status: 'active',
      steps: [
        { text: '收集资料', status: 'completed' },
        { text: '撰写初稿', status: 'in_progress' },
        { text: '校对', status: 'pending' },
        { text: '归档', status: 'pending' }
      ]
    });
    view.rerender(<SessionTimeline {...props} state={stateWith(items)} />);
    expect(screen.getByRole('region', { name: '计划' }).textContent).toContain('1/4');
    expect(
      (
        screen
          .getByRole('region', { name: '计划' })
          .querySelector('.sess-plan-summary-bar > i') as HTMLElement
      ).style.width
    ).toBe(`${(1 / 3) * 100}%`);
    // The fill slides through CSS and stands still under reduced motion.
    const css = readFileSync(resolve(process.cwd(), 'app/session/session.css'), 'utf8');
    expect(css).toMatch(/\.sess-plan-summary-bar > i \{[^}]*transition: width 300ms ease-out/s);
    expect(css).toMatch(
      /@media \(prefers-reduced-motion: reduce\) \{\s*\.sess-plan-summary-bar > i \{[^}]*transition: none/s
    );
  });
  it('shows the latest checklist while working and keeps its record when the turn ends incomplete', () => {
    const items = [
      item('plan:r1', 'plan', {
        runId: 'r1',
        answeringInputSeq: 1,
        steps: [
          { text: '读取目录', status: 'completed' },
          { text: '澄清主题', status: 'in_progress' }
        ]
      }),
      item('run:r1', 'notice', {
        runId: 'r1',
        answeringInputSeq: 1,
        lastEventType: 'run.settled',
        status: 'succeeded'
      }),
      item('call:r2', 'call', {
        runId: 'r2',
        answeringInputSeq: 1,
        tool: 'web.search',
        status: 'running'
      })
    ];
    const props = { draft: false, onSurfaceApplied: vi.fn() };
    const view = render(<SessionTimeline {...props} state={stateWith(items)} />);
    for (const turn of document.querySelectorAll<HTMLButtonElement>(
      '[data-turn-process][aria-expanded="false"]'
    ))
      fireEvent.click(turn);
    // The lone running search is its own row, not a collapsed group.
    expect(screen.queryByRole('button', { name: /操作组/ })).toBeNull();
    expect(screen.getAllByRole('region', { name: '计划' })).toHaveLength(1);
    expect(screen.getByRole('region', { name: '计划' }).textContent).toContain('1/2');
    items.push(
      item('plan:r2', 'plan', {
        runId: 'r2',
        answeringInputSeq: 1,
        steps: [
          { text: '读取目录', status: 'completed' },
          { text: '澄清主题', status: 'completed' },
          { text: '执行测试', status: 'in_progress' }
        ]
      })
    );
    const updated = stateWith(items);
    view.rerender(<SessionTimeline {...props} state={updated} />);
    expect(screen.getAllByRole('region', { name: '计划' })).toHaveLength(1);
    expect(screen.getByRole('region', { name: '计划' }).textContent).toContain('2/3');
    expect(screen.getByRole('region', { name: '计划' }).getAttribute('data-live')).toBe('true');
    expect(updated.items['plan:r1']).toBeDefined();
    items.push(
      item('run:r2', 'notice', {
        runId: 'r2',
        answeringInputSeq: 1,
        lastEventType: 'run.settled',
        status: 'failed',
        failure: {
          code: 'recovery_unavailable',
          message: '会话记录无法恢复（session_checkpoint_budget_exceeded），请重新发送消息。'
        }
      })
    );
    const settled = stateWith(items);
    view.rerender(<SessionTimeline {...props} state={settled} />);
    const plan = screen.getByRole('region', { name: '计划' });
    expect(within(plan).getByText('2/3')).toBeTruthy();
    expect(within(plan).getByText('澄清主题')).toBeTruthy();
    expect(plan.hasAttribute('data-live')).toBe(false);
    fireEvent.click(within(plan).getByRole('button', { name: '计划' }));
    expect(
      within(plan)
        .getAllByRole('listitem')
        .map((step) => step.textContent)
    ).toEqual(['已完成读取目录', '已完成澄清主题']);
    expect(screen.queryByText('执行测试')).toBeNull();
    expect(screen.getByRole('status').textContent).toBe('本次任务未能恢复。你可以在当前会话继续。');
    expect(screen.queryByText('你可以直接说「继续」，也可以补充新的要求。')).toBeNull();
    expect(settled.items['plan:r2']).toMatchObject({ payload: items.at(-2)!.payload });
  });
  it('gives a sent message an author while the reply has not produced any step', () => {
    render(
      <SessionTimeline
        state={stateWith([item('u', 'user_message', { text: '开始' })], {
          liveRun: { id: 'run-live' }
        })}
        draft={false}
        onSurfaceApplied={vi.fn()}
      />
    );
    const turn = screen.getByRole('article', { name: 'KeeCo 的回复' });
    expect(turn.querySelector('.sess-live-elapsed')).toBeTruthy();
    expect(turn.querySelector('.sess-live-label')).toBeNull();
  });
  it('uses the main agent supplied by the conversation before the first processing step', () => {
    const profile = { name: '研究助手' };
    const messages = [item('u', 'user_message', { text: '开始', inputSeq: 1 })];
    const props = { draft: false, onSurfaceApplied: vi.fn(), agentProfile: profile };
    const live = { liveRun: { runId: 'current', status: 'running' } };
    const view = render(<SessionTimeline {...props} state={stateWith(messages, live)} />);
    expect(screen.queryByText(profile.name)).toBeNull();
    expect(screen.getByRole('article', { name: `${profile.name} 的回复` })).toBeTruthy();
    expect(screen.queryByText('KeeCo')).toBeNull();
    view.rerender(
      <SessionTimeline
        {...props}
        state={stateWith(
          [
            ...messages,
            item('reply', 'agent_message', {
              runId: 'current',
              answeringInputSeq: 1,
              text: '已经开始。'
            }),
            item('steer', 'user_message', { text: '补充材料', inputSeq: 2 })
          ],
          live
        )}
      />
    );
    expect(screen.queryByText(profile.name)).toBeNull();
    expect(
      screen.getAllByRole('article', { name: `${profile.name} 的回复` }).length
    ).toBeGreaterThan(0);
    expect(screen.getByText('补充材料')).toBeTruthy();
  });
  it('keeps the running plan between its actual steps and one status at the bottom', () => {
    render(
      <SessionTimeline
        state={stateWith(
          [
            item('u', 'user_message', { text: '规划行程', sourceInputSeq: 1 }),
            item('c1', 'call', {
              runId: 'r1',
              sourceInputSeq: 1,
              tool: 'web.search',
              status: 'succeeded'
            }),
            item('plan:r1', 'plan', {
              runId: 'r1',
              sourceInputSeq: 1,
              steps: [
                { text: '查资料', status: 'completed' },
                { text: '排行程', status: 'in_progress' },
                { text: '写页面', status: 'pending' }
              ]
            }),
            item('c2', 'call', {
              runId: 'r1',
              sourceInputSeq: 1,
              tool: 'web.search',
              status: 'running',
              receipt: { parameters: { query: '上海 三日游' } }
            })
          ],
          { liveRun: { id: 'r1' } }
        )}
        draft={false}
        onSurfaceApplied={vi.fn()}
      />
    );
    const turn = screen.getByRole('article', { name: 'KeeCo 的回复' });
    const process = within(turn).getByRole('region', { name: '处理过程' });
    expect(within(turn).getByRole('button', { name: '已搜索，已完成' })).toBeTruthy();
    const plan = within(turn).getByRole('region', { name: '计划' });
    expect(process.contains(plan)).toBe(true);
    expect(plan.getAttribute('data-live')).toBe('true');
    fireEvent.click(within(plan).getByRole('button', { name: '计划' }));
    expect(plan.querySelector('li[data-status="in_progress"] .sess-spinner')).toBeTruthy();
    expect(process.querySelector('.sess-process-toggle')).toBeNull();
    expect(turn.querySelectorAll('.sess-live-dot')).toHaveLength(1);
    expect(turn.querySelectorAll('.sess-live-elapsed')).toHaveLength(1);
    expect(
      [...process.querySelectorAll('[data-process-item-id]')].map((node) =>
        node.getAttribute('data-process-item-id')
      )
    ).toEqual(['c1', 'plan:r1', 'c2']);
  });
  it('keeps the active tool timer above the composer and retains the completed checklist', async () => {
    const items = [
      item('u', 'user_message', { text: '规划行程', sourceInputSeq: 1 }),
      item('plan:r1', 'plan', {
        runId: 'r1',
        sourceInputSeq: 1,
        steps: [
          { text: '查资料', status: 'completed' },
          { text: '排行程', status: 'in_progress' }
        ]
      }),
      item('c2', 'call', {
        runId: 'r1',
        sourceInputSeq: 1,
        tool: 'web.search',
        status: 'running'
      })
    ];
    const props = {
      draft: false,
      onSurfaceApplied: vi.fn(),
      hoistLivePlan: true,
      tail: renderStatusRow
    };
    const view = render(
      <SessionTimeline {...props} state={stateWith(items, { liveRun: { id: 'r1' } })} />
    );
    const turn = screen.getByRole('article', { name: 'KeeCo 的回复' });
    expect(within(turn).queryByRole('region', { name: '计划' })).toBeNull();
    expect(turn.textContent).not.toContain('排行程');
    expect(turn.querySelector('[data-process-item-id="c2"]')).toBeTruthy();
    expect(turn.querySelector('.sess-live')).toBeNull();
    expect(turn.querySelector('.sess-live-dot, .sess-live-elapsed')).toBeNull();
    const statusRow = screen.getByRole('group', { name: '会话状态' });
    expect(statusRow.parentElement?.className).toBe('sess-scroll-tail');
    expect(within(statusRow).getByRole('status').textContent).toBe('运行中');
    expect(statusRow.querySelector('.sess-live-dot')).toBeTruthy();
    expect(statusRow.querySelector('.sess-live-elapsed')).toBeTruthy();
    expect(statusRow.querySelector('.sess-status-run .sess-live-elapsed')).toBeTruthy();
    expect(view.container.querySelectorAll('.sess-live-elapsed')).toHaveLength(1);
    items.push(
      item('run:r1', 'notice', {
        runId: 'r1',
        answeringInputSeq: 1,
        lastEventType: 'run.settled',
        status: 'succeeded'
      })
    );
    view.rerender(<SessionTimeline {...props} state={stateWith(items)} />);
    expect(screen.queryByRole('group', { name: '会话状态' })).toBeNull();
    const toggle = screen.getByRole('button', { name: '工作过程' });
    if (toggle.getAttribute('aria-expanded') === 'false') fireEvent.click(toggle);
    const plan = await screen.findByRole('region', { name: '计划' });
    expect(plan.textContent).toContain('1/2');
    expect(plan.hasAttribute('data-live')).toBe(false);
  });
  it.each(['office.use', 'plugin.keeco-office', 'office.edit', 'session.office'])(
    'shows the confirmed filename from an earlier round while streaming an existing Office edit with %s',
    (toolName) => {
      const receipt = (key: string, name: string) =>
        item(key, 'call', {
          runId: 'r1',
          sourceInputSeq: 1,
          tool: 'office.use',
          status: 'succeeded',
          receipt: { provider: 'office', operation: 'read', output: { documentId: 'doc-1', name } }
        });
      let state = stateWith([
        item('q1', 'user_message', { text: '打开文档', inputSeq: 1 }),
        receipt('prior', '会议纪要.docx'),
        { ...receipt('foreign', '另一会话.docx'), sessionId: 's2' },
        item('q2', 'user_message', { text: '修改文档', inputSeq: 2 }),
        item('model', 'call', {
          runId: 'r2',
          sourceInputSeq: 2,
          tool: 'model.generate',
          callId: 'm2',
          status: 'running'
        })
      ]);
      state = sessionViewReducer(state, {
        type: 'envelope',
        envelope: {
          kind: 'preview',
          frame: {
            sessionId: 's1',
            runId: 'r2',
            itemId: 'draft',
            anchorItemId: 'model',
            attemptId: 'a',
            streamEpoch: 'e',
            chunkIndex: 0,
            contentKind: 'tool',
            toolName,
            delta: '{"operation":"transact","arguments":{"documentId":"doc-1","replacement":"正文'
          }
        }
      });
      render(<SessionTimeline state={state} draft={false} onSurfaceApplied={vi.fn()} />);
      for (const toggle of document.querySelectorAll<HTMLButtonElement>(
        '[data-turn-process][aria-expanded="false"]'
      ))
        fireEvent.click(toggle);
      const card = screen.getByRole('region', { name: /正在准备/ });
      expect(card.textContent).toContain('会议纪要.docx');
      expect(card.textContent).not.toContain('另一会话.docx');
    }
  );
  it('shows a file as it is being written, then hands over to the recorded call', () => {
    const args = JSON.stringify({
      operation: 'transact',
      arguments: {
        documentId: 'doc-1',
        commands: JSON.stringify([
          { type: 'replaceSourceText', replacement: '<html>\n<body>\n<h1>上海三日游</h1>\n' }
        ])
      }
    });
    const partial = args.slice(0, args.indexOf('上海三日游') + 5);
    let state = stateWith([
      item('u', 'user_message', { text: '写一个页面', sourceInputSeq: 1 }),
      item('native-call:r1:m1', 'call', {
        runId: 'r1',
        sourceInputSeq: 1,
        tool: 'model.generate',
        callId: 'm1',
        status: 'running'
      })
    ]);
    state = sessionViewReducer(state, {
      type: 'envelope',
      envelope: {
        kind: 'preview',
        frame: {
          sessionId: 's1',
          runId: 'r1',
          itemId: 'native-call:r1:tool:t1',
          anchorItemId: 'native-call:r1:m1',
          attemptId: 'a1',
          streamEpoch: 'ep1',
          chunkIndex: 0,
          delta: partial,
          contentKind: 'tool',
          toolName: 'office.use'
        }
      }
    });
    const { rerender } = render(
      <SessionTimeline state={state} draft={false} onSurfaceApplied={vi.fn()} />
    );
    for (const turn of document.querySelectorAll<HTMLButtonElement>(
      '[data-turn-process][aria-expanded="false"]'
    ))
      fireEvent.click(turn);
    // The streaming file is the group's only member, so it shows on its own.
    expect(screen.queryByRole('button', { name: /操作组/ })).toBeNull();
    const card = screen.getByRole('region', { name: /正在准备写入/ });
    expect(card.textContent).not.toContain('<h1>上海三日游');
    expect(within(card).getByText(/^\d+ B$/)).toBeTruthy();
    expect(within(card).getByText('3 行')).toBeTruthy();
    const turn = screen.getByRole('article', { name: 'KeeCo 的回复' });
    expect(within(turn).getByRole('region', { name: '处理过程' }).contains(card)).toBe(true);
    expect(turn.querySelector('.sess-live-label')).toBeNull();
    expect(turn.querySelectorAll('.sess-live-dot')).toHaveLength(1);
    expect(turn.querySelectorAll('.sess-live-elapsed')).toHaveLength(1);
    const recorded = sessionViewReducer(state, {
      type: 'itemsLoaded',
      items: [
        item('native-call:r1:tool:t1', 'call', {
          runId: 'r1',
          sourceInputSeq: 1,
          tool: 'office.use',
          status: 'running'
        })
      ]
    });
    rerender(<SessionTimeline state={recorded} draft={false} onSurfaceApplied={vi.fn()} />);
    expect(screen.queryByRole('region', { name: /正在准备写入/ })).toBeNull();
  });
  it('preserves a public summary’s disclosure through streaming, saving and reopening', async () => {
    const model = item('model', 'call', { runId: 'r1', tool: 'model.generate', status: 'running' });
    const state = stateWith([model], { liveRun: { id: 'r1' } });
    state.previews = {
      message: {
        runId: 'r1',
        anchorItemId: 'model',
        attemptId: 'a1',
        streamEpoch: 'e1',
        chunks: { 0: '核对' },
        chunkKinds: { 0: 'reasoning_summary' }
      }
    };
    const props = { draft: false, onSurfaceApplied: vi.fn() };
    const view = render(<SessionTimeline {...props} state={state} />);
    const details = () => view.container.querySelector('.sess-reasoning [aria-expanded]');
    const reasoningRow = () => view.container.querySelector('[data-variant="think"]');
    expect(details()?.getAttribute('aria-expanded')).toBe('false');
    expect(reasoningRow()?.getAttribute('data-state')).toBe('running');
    expect(reasoningRow()?.hasAttribute('data-preview')).toBe(true);
    expect(screen.getByText('核对')).toBeTruthy();
    expect(screen.queryByText('正在思考')).toBeNull();
    expect(view.container.querySelectorAll('.sess-live-elapsed')).toHaveLength(1);
    expect(details()?.querySelector('[data-summary-chevron]')).toBeTruthy();
    fireEvent.click(details()!);
    expect(await screen.findByText('核对')).toBeTruthy();
    const preview = state.previews.message!;
    view.rerender(
      <SessionTimeline
        {...props}
        state={{
          ...state,
          previews: {
            message: {
              ...preview,
              chunks: { 0: '核对', 1: '条件。' },
              chunkKinds: { 0: 'reasoning_summary', 1: 'reasoning_summary' }
            }
          }
        }}
      />
    );
    expect(await screen.findByText('核对条件。')).toBeTruthy();
    view.rerender(
      <SessionTimeline
        {...props}
        state={{
          ...state,
          previews: {
            message: {
              ...preview,
              chunks: { 0: '核对条件。', 1: '答复' },
              chunkKinds: { 0: 'reasoning_summary', 1: 'text' }
            }
          }
        }}
      />
    );
    expect(await screen.findByText('答复')).toBeTruthy();
    expect(reasoningRow()?.getAttribute('data-state')).toBe('ok');
    expect(details()?.getAttribute('aria-expanded')).toBe('true');
    const finished = stateWith([
      item('message', 'agent_message', {
        runId: 'r1',
        text: '答复',
        reasoningSummary: '核对条件。\n\n已确认范围。'
      })
    ]);
    view.rerender(<SessionTimeline {...props} state={finished} />);
    expect(details()?.getAttribute('aria-expanded')).toBe('true');
    expect(screen.getByText('已确认范围。')).toBeTruthy();
    view.unmount();
    const restored = render(<SessionTimeline {...props} state={finished} />);
    const summary = restored.getByRole('button', { name: '思考' });
    expect(summary.getAttribute('aria-expanded')).toBe('true');
    fireEvent.click(summary);
    expect(summary.getAttribute('aria-expanded')).toBe('false');
    expect(summary.textContent).toBe('思考核对条件。');
    expect(screen.queryByText('已确认范围。')).toBeNull();
  });
  it('shows the current model retry and reason, then removes it when the retry clears', () => {
    const model = { runId: 'r1', tool: 'model.generate', status: 'running' };
    const props = { draft: false, onSurfaceApplied: vi.fn() };
    let state = stateWith([item('model', 'call', model)], { liveRun: { id: 'r1' } });
    const view = render(<SessionTimeline {...props} state={state} />);
    const update = (chunkIndex: number, modelRetry: SessionModelRetry | null) => {
      state = sessionViewReducer(state, {
        type: 'envelope',
        envelope: {
          kind: 'preview',
          frame: {
            sessionId: 's1',
            runId: 'r1',
            itemId: 'model-retry:r1:attempt',
            anchorItemId: 'model',
            streamEpoch: 'attempt',
            attemptId: 'attempt',
            chunkIndex,
            modelRetry,
            delta: ''
          }
        }
      });
      view.rerender(<SessionTimeline {...props} state={state} />);
    };
    const service: SessionModelRetry = {
      attempt: 1,
      maxRetries: 10,
      reason: 'provider_service_unavailable'
    };
    update(0, service);
    expect(screen.getByText('正在重试 1/10，模型服务暂时不可用').getAttribute('role')).toBe(
      'status'
    );
    update(2, { ...service, attempt: 3, reason: 'provider_rate_limited' });
    const capsule = view.container.querySelector('.sess-model-retry');
    expect(view.container.querySelectorAll('.sess-model-retry')).toHaveLength(1);
    expect(capsule?.textContent).toBe('正在重试 3/10，模型服务限流');
    expect(
      capsule?.querySelector('.sess-live-elapsed, .sess-live-model, .sess-live-tokens')
    ).toBeNull();
    expect(screen.queryByText('正在思考')).toBeNull();

    state = sessionViewReducer(state, { type: 'connection', value: 'offline' });
    view.rerender(<SessionTimeline {...props} state={state} />);
    expect(screen.queryByText(/正在重试/)).toBeNull();
    update(2, { ...service, attempt: 3, reason: 'provider_rate_limited' });
    expect(screen.getByText('正在重试 3/10，模型服务限流')).toBeTruthy();

    update(3, null);
    update(1, { ...service, attempt: 2 });
    expect(screen.queryByText(/正在重试/)).toBeNull();
    expect(view.container.querySelectorAll('.sess-live-elapsed')).toHaveLength(1);
    expect(screen.queryByText('等待模型回复')).toBeNull();

    update(4, { ...service, attempt: 4, reason: 'provider_quota_exceeded' });
    expect(screen.getByText('正在重试 4/10，模型服务额度不足')).toBeTruthy();
    update(5, { attempt: 11, reason: 'provider_unreachable' });
    expect(screen.getByText('连接不上模型服务，网络恢复后自动继续')).toBeTruthy();
    update(6, { ...service, attempt: 10, reason: 'connected_model_unavailable' });
    expect(screen.getByText('正在重试 10/10，模型服务暂时不可用')).toBeTruthy();
    const statusRow = view.container.querySelector('.sess-turn-model-status');
    state = sessionViewReducer(state, {
      type: 'itemsLoaded',
      items: [item('model', 'call', { ...model, status: 'failed' })]
    });
    view.rerender(<SessionTimeline {...props} state={state} />);
    expect(screen.getByText('正在重试 10/10，模型服务暂时不可用')).toBeTruthy();
    expect(screen.queryByText('正在思考')).toBeNull();
    state = sessionViewReducer(state, {
      type: 'itemsLoaded',
      items: [
        item('run:r1', 'notice', {
          runId: 'r1',
          lastEventType: 'run.settled',
          modelMessageProjection: true,
          status: 'failed',
          failure: { code: 'connected_model_unavailable', retryCount: 10 }
        })
      ]
    });
    view.rerender(<SessionTimeline {...props} state={state} />);
    expect(view.container.querySelector('.sess-turn-model-status')).toBe(statusRow);
    expect(screen.queryByText(/正在重试/)).toBeNull();
    expect(screen.getByRole('status').textContent).toContain('所选企业模型当前不可用');
    expect(screen.getByRole('status').textContent).toContain('已自动重试 10 次');
  });

  it('does not claim a reply is being loaded when a model call succeeds without a message', () => {
    const model = { runId: 'r1', tool: 'model.generate', status: 'running' };
    const frame = {
      sessionId: 's1',
      runId: 'r1',
      itemId: 'message',
      anchorItemId: 'model',
      streamEpoch: 'epoch',
      attemptId: 'attempt',
      chunkIndex: 0,
      contentKind: 'reasoning_summary' as const,
      delta: '先核对可用工具。'
    };
    const active = sessionViewReducer(
      stateWith([item('model', 'call', model)], { liveRun: { id: 'r1' } }),
      { type: 'envelope', envelope: { kind: 'preview', frame } }
    );
    const props = { draft: false, onSurfaceApplied: vi.fn() };
    const view = render(<SessionTimeline {...props} state={active} />);
    expect(screen.getByText(frame.delta)).toBeTruthy();

    const settled = sessionViewReducer(active, {
      type: 'itemsLoaded',
      items: [item('model', 'call', { ...model, status: 'succeeded' })]
    });
    view.rerender(<SessionTimeline {...props} state={settled} />);
    expect(screen.getByText(frame.delta)).toBeTruthy();
    expect(screen.queryByText('正在读取已保存的回复。')).toBeNull();

    const retracted = sessionViewReducer(settled, {
      type: 'envelope',
      envelope: {
        kind: 'preview',
        frame: { ...frame, streamEpoch: 'epoch:retracted', contentKind: 'text', delta: '' }
      }
    });
    view.rerender(<SessionTimeline {...props} state={retracted} />);
    expect(screen.queryByText(frame.delta)).toBeNull();
  });
  it('shows the answer once when the published reasoning summary is the same text', async () => {
    const state = stateWith([
      item('message', 'agent_message', { runId: 'r1', text: '答复', reasoningSummary: '答复' })
    ]);
    render(<SessionTimeline state={state} draft={false} onSurfaceApplied={vi.fn()} />);
    expect(await screen.findAllByText('答复')).toHaveLength(1);
    fireEvent.click(screen.getByRole('button', { name: /^思考/ }));
    expect(screen.getAllByText('答复')).toHaveLength(2);
  });
  it('excludes provider-private reasoning during streaming, settlement and reopen', async () => {
    const plugin = item('plugin', 'call', {
      runId: 'r1',
      lastEventType: 'plugin.applied',
      title: '加载资料插件',
      status: 'succeeded'
    });
    const model = item('model', 'call', { runId: 'r1', tool: 'model.generate', status: 'running' });
    const state = stateWith([plugin, model], { liveRun: { id: 'r1' } });
    const props = { draft: false, onSurfaceApplied: vi.fn() };
    const view = render(<SessionTimeline {...props} state={state} />);
    expect(view.container.querySelectorAll('.sess-live-dot')).toHaveLength(1);
    expect(screen.queryByRole('button', { name: /操作组/ })).toBeNull();
    state.previews = {
      message: {
        runId: 'r1',
        anchorItemId: 'model',
        attemptId: 'a1',
        streamEpoch: 'e1',
        chunks: { 0: 'Checking the request.' },
        chunkKinds: { 0: 'reasoning' }
      }
    };
    view.rerender(<SessionTimeline {...props} state={{ ...state }} />);
    expect(view.container.querySelector('.sess-reasoning')).toBeNull();
    const answering = {
      ...state,
      previews: {
        message: {
          ...state.previews.message!,
          chunks: { 0: 'Checking the request.', 1: '你好！' },
          chunkKinds: { 0: 'reasoning' as const, 1: 'text' as const }
        }
      }
    };
    view.rerender(<SessionTimeline {...props} state={answering} />);
    expect(await screen.findByText('你好！')).toBeTruthy();
    expect(view.container.querySelector('.sess-reasoning')).toBeNull();
    expect(screen.queryByText('Checking the request.')).toBeNull();
    const finished = stateWith([
      plugin,
      item('message', 'agent_message', {
        runId: 'r1',
        text: '你好！',
        reasoning: 'Checking the request.'
      }),
      item('settled', 'notice', {
        runId: 'r1',
        lastEventType: 'run.settled',
        status: 'succeeded',
        resultItemId: 'message'
      })
    ]);
    view.rerender(<SessionTimeline {...props} state={finished} />);
    expect(view.container.querySelector('.sess-reasoning')).toBeNull();
    view.unmount();
    const reload = render(<SessionTimeline {...props} state={finished} />);
    expect(reload.container.querySelector('.sess-live-dot')).toBeNull();
    expect(screen.getByText('资料插件').closest('[hidden]')).not.toBeNull();
    fireEvent.click(screen.getByRole('button', { name: '工作过程' }));
    expect(screen.getByText('资料插件').closest('[hidden]')).toBeNull();
    expect(screen.queryByRole('button', { name: /已使用工具/ })).toBeNull();
    expect(reload.container.querySelector('.sess-reasoning')).toBeNull();
    expect(screen.getByText('你好！')).toBeTruthy();
  });
  it('never manufactures activity, reasoning or artifacts from assistant prose', () => {
    render(
      <SessionTimeline
        state={stateWith([item('message', 'agent_message', { text: '我将搜索网页并创建报告。' })])}
        draft={false}
        onSurfaceApplied={vi.fn()}
      />
    );
    expect(screen.getByText('我将搜索网页并创建报告。')).toBeTruthy();
    expect(screen.queryByText('思考')).toBeNull();
    expect(screen.queryByRole('region', { name: '处理过程' })).toBeNull();
    expect(screen.queryByRole('region', { name: '产物版本' })).toBeNull();
  });
  it('renders protocol-designated summaries and intermediate Markdown without a duplicate model result card', () => {
    render(
      <SessionTimeline
        state={stateWith([
          item('model', 'call', {
            tool: 'model.generate',
            runId: 'r',
            callId: 'm',
            status: 'succeeded',
            receipt: { output: '先**读取**资料' }
          }),
          item('message', 'agent_message', {
            runId: 'r',
            callId: 'm',
            text: '先**读取**资料',
            externalActivity: { provider: 'codex', evidence: 'external-agent-reported' },
            reasoning: '需要核对来源。'
          }),
          item('tool', 'call', { runId: 'r', tool: 'files.read', status: 'running' })
        ])}
        draft={false}
        onSurfaceApplied={vi.fn()}
      />
    );
    expect(screen.getByText('思考')).toBeTruthy();
    expect(screen.getByText('读取').tagName).toBe('STRONG');
    expect(screen.queryByText('生成回复')).toBeNull();
    expect(screen.queryByRole('region', { name: '结果' })).toBeNull();
    expect(screen.getByText('需要核对来源。')).toBeTruthy();
  });
  it('keeps tool tool rows within their reply boundaries and opens details in place', () => {
    renderWithQueryClient(
      <SessionTimeline
        state={stateWith([
          item('c1', 'call', { runId: 'r1', tool: 'memory.read', status: 'succeeded' }),
          item('c2', 'call', { runId: 'r1', tool: 'model.generate', status: 'succeeded' }),
          item('reply', 'agent_message', {
            runId: 'r1',
            phase: 'final_answer',
            text: '第一轮完成'
          }),
          item('run:r1', 'notice', {
            runId: 'r1',
            lastEventType: 'run.settled',
            status: 'succeeded'
          }),
          item('c3', 'call', {
            runId: 'r2',
            tool: 'text.normalize',
            status: 'succeeded',
            receipt: { output: { text: 'hello' } }
          }),
          item('c4', 'call', { runId: 'r2', tool: 'model.generate', status: 'succeeded' }),
          item('run:r2', 'notice', {
            runId: 'r2',
            lastEventType: 'run.settled',
            status: 'succeeded'
          })
        ])}
        draft={false}
        onSurfaceApplied={vi.fn()}
      />
    );
    expect(screen.getAllByRole('region', { name: '处理过程' })).toHaveLength(2);
    expect(screen.getByText('第一轮完成')).toBeTruthy();
    const normalize = screen.getByRole('button', { name: '规范化文本，已完成' });
    expect(normalize.getAttribute('aria-expanded')).toBe('false');
    for (const turn of document.querySelectorAll<HTMLButtonElement>(
      '[data-turn-process][aria-expanded="false"]'
    ))
      fireEvent.click(turn);
    expect(screen.getByRole('button', { name: '读取记忆，已完成' })).toBeTruthy();
    expect(normalize.getAttribute('aria-expanded')).toBe('false');
    expect(screen.queryByRole('region', { name: '结果' })).toBeNull();
    fireEvent.click(normalize);
    expect(screen.getByRole('region', { name: '执行输出' }).textContent).toContain('hello');
  });

  it('shows an individual plugin call between replies in live work and after reload', () => {
    const compile = item('compile', 'call', {
      runId: 'r1',
      tool: 'klein.compile',
      status: 'succeeded',
      toolDisplay: { provider: 'Klein', operation: '编译项目' }
    });
    const entries = [
      item('progress', 'agent_message', {
        runId: 'r1',
        phase: 'commentary',
        text: '开始编译。'
      }),
      compile
    ];
    const props = { draft: false, onSurfaceApplied: vi.fn() };
    const live = renderWithQueryClient(
      <SessionTimeline {...props} state={stateWith(entries, { liveRun: { id: 'r1' } })} />
    );
    const step = screen.getByRole('button', { name: '编译项目，已完成' });
    expect(step.getAttribute('aria-expanded')).toBe('false');
    expect(screen.queryByRole('button', { name: /操作组/ })).toBeNull();
    fireEvent.click(step);
    expect(step.getAttribute('aria-expanded')).toBe('true');
    fireEvent.click(step);
    live.unmount();

    renderWithQueryClient(
      <SessionTimeline
        {...props}
        state={stateWith([
          ...entries,
          item('result', 'agent_message', {
            runId: 'r1',
            text: '已核对回执。',
            phase: 'final_answer'
          }),
          item('settled:r1', 'notice', {
            runId: 'r1',
            lastEventType: 'run.settled',
            status: 'succeeded'
          })
        ])}
      />
    );
    fireEvent.click(screen.getByRole('button', { name: '工作过程' }));
    const historicalStep = screen.getByRole('button', { name: '编译项目，已完成' });
    expect(historicalStep.getAttribute('aria-expanded')).toBe('false');
    expect(
      historicalStep.compareDocumentPosition(screen.getByText('已核对回执。')) &
        Node.DOCUMENT_POSITION_FOLLOWING
    ).toBeTruthy();
  });

  it('renders semantic items in natural alternation from the one store', () => {
    render(
      <SessionTimeline
        state={stateWith([
          item('input:i1', 'user_message', { inputSeq: 1, excerpt: '整理这份资料' }),
          item('call:c1', 'call', {
            runId: 'r1',
            answeringInputSeq: 1,
            tool: 'files.scan',
            status: 'succeeded'
          }),
          item('run:r1', 'agent_message', {
            runId: 'r1',
            answeringInputSeq: 1,
            phase: 'final_answer',
            summary: '已完成整理，共 3 个文件。'
          }),
          item('settled:r1', 'notice', {
            runId: 'r1',
            lastEventType: 'run.settled',
            status: 'succeeded'
          })
        ])}
        draft={false}
        onSurfaceApplied={vi.fn()}
      />
    );
    expect(screen.getByText('整理这份资料')).toBeTruthy();
    expect(screen.getByText('已完成整理，共 3 个文件。')).toBeTruthy();
    expect(screen.getByText('已搜索').closest('[hidden]')).not.toBeNull();
    for (const turn of document.querySelectorAll<HTMLButtonElement>(
      '[data-turn-process][aria-expanded="false"]'
    ))
      fireEvent.click(turn);
    expect(screen.getByText('已搜索')).toBeTruthy();
    // One timeline, not a second message list.
    expect(screen.getAllByLabelText('会话时间线')).toHaveLength(1);
  });

  it('renders a KeeBot handoff receipt as a light card that opens the home session', () => {
    function Probe() {
      return <output data-testid="loc">{useLocation().pathname}</output>;
    }
    render(
      <MemoryRouter initialEntries={['/session/s1']}>
        <Routes>
          <Route path="/session/:sessionId" element={<Probe />} />
        </Routes>
        <SessionTimeline
          state={stateWith([
            item('input:i1', 'user_message', { inputSeq: 1, excerpt: '@KeeBot 整理这份资料' }),
            item('keebot-handoff:inp-9', 'notice', {
              lastEventType: 'keebot.handoff',
              homeSessionId: 'kee-home',
              disposition: 'queued',
              excerpt: '整理这份资料'
            })
          ])}
          draft={false}
          onSurfaceApplied={vi.fn()}
        />
      </MemoryRouter>
    );
    expect(screen.getByText('已转交 KeeBot')).toBeTruthy();
    expect(screen.getByText('整理这份资料')).toBeTruthy();
    expect(screen.getByTestId('loc').textContent).toBe('/session/s1');
    fireEvent.click(screen.getByRole('button', { name: '已转交 KeeBot' }));
    expect(screen.getByTestId('loc').textContent).toBe('/session/kee-home');
  });

  it('streams a preview fragment as its own bubble before the item commits', async () => {
    const base = stateWith([item('input:i1', 'user_message', { excerpt: '继续' })]);
    const streaming = sessionViewReducer(base, {
      type: 'envelope',
      envelope: {
        kind: 'preview',
        frame: {
          sessionId: 's1',
          runId: 'r2',
          itemId: 'run:r2',
          attemptId: 'a1',
          streamEpoch: 'ep1',
          chunkIndex: 0,
          delta: '正在生成第一段…'
        }
      }
    });
    render(<SessionTimeline state={streaming} draft={false} onSurfaceApplied={vi.fn()} />);
    // The reveal hook animates fragments in over frames; the full text is
    // visible once the stream settles.
    expect(await screen.findByText('正在生成第一段…')).toBeTruthy();
  });

  it('leaves open questions and pending approvals to the dock above the composer', () => {
    render(
      <SessionTimeline
        state={stateWith([
          item('q:1', 'question', { question: '使用哪个数据源？', reason: '存在两个候选' }),
          item('call:c1', 'call', {
            tool: 'web.fetch',
            status: 'intended',
            runId: 'r1',
            callId: 'c1',
            approval: { status: 'pending', requestDigest: 'a'.repeat(64), mode: 'always_ask' }
          })
        ])}
        draft={false}
        onSurfaceApplied={vi.fn()}
      />
    );
    expect(screen.queryByText('使用哪个数据源？')).toBeNull();
    expect(screen.queryByRole('button', { name: '批准' })).toBeNull();
    expect(screen.getByRole('button', { name: /阅读网页，等待确认/ })).toBeTruthy();
  });

  it('shows why a recorded answer did not start a continuation', () => {
    const question = (reason: string) =>
      item('question:q', 'question', {
        askedByRun: 'r1',
        question: '使用哪个项目？',
        answer: '人力资源',
        status: 'resolved',
        lastEventType: 'question.follow_up_refused',
        reason,
        message: 'private diagnostic'
      });
    const renderQuestion = (reason: string) => (
      <SessionTimeline
        state={stateWith([
          item('request', 'user_message', { inputSeq: 1, text: '核对项目资料' }),
          item('read', 'call', {
            tool: 'files.read',
            status: 'succeeded',
            runId: 'r1',
            sourceInputSeq: 1
          }),
          question(reason),
          item('reply', 'agent_message', {
            phase: 'final_answer',
            text: '请选择项目。',
            runId: 'r1',
            sourceInputSeq: 1
          }),
          item('settlement', 'notice', {
            status: 'succeeded',
            runId: 'r1',
            lastEventType: 'run.settled',
            modelMessageProjection: true
          })
        ])}
        draft={false}
        onSurfaceApplied={vi.fn()}
      />
    );
    const { rerender } = render(renderQuestion('unknown_side_effect'));
    expect(screen.getAllByText('人力资源')).toHaveLength(1);
    const status = screen.getByRole('status');
    expect(status.textContent).toBe('回答已保存。请先核对前次操作的结果，再从输入框继续。');
    expect(
      screen.getByText('使用哪个项目？').compareDocumentPosition(status) &
        Node.DOCUMENT_POSITION_FOLLOWING
    ).toBeTruthy();
    rerender(renderQuestion('private refusal'));
    expect(screen.getByRole('status').textContent).toBe(
      '回答已保存，后续任务未启动。你可以从输入框继续。'
    );
    expect(screen.queryByText(/private/)).toBeNull();
  });

  it('keeps answered questions as ordered question-and-answer receipts without repeated status headings', () => {
    const { container } = render(
      <SessionTimeline
        state={stateWith([
          item('q:1', 'question', { question: '方向？', status: 'answered', answer: '技术架构' }),
          item('q:2', 'question', { question: '听众？', status: 'answered', answer: '项目团队' })
        ])}
        draft={false}
        onSurfaceApplied={vi.fn()}
      />
    );
    const receipts = container.querySelectorAll('[data-question-reply]');
    expect(receipts).toHaveLength(2);
    expect(container.querySelectorAll('.sess-question-results')).toHaveLength(1);
    expect(receipts[0]?.closest('.sess-question-results')).toBe(
      receipts[1]?.closest('.sess-question-results')
    );
    expect(container.querySelector('[data-question-reply] .sess-interaction-kind')).toBeNull();
    expect(receipts[0]?.querySelector('dt')?.textContent).toBe('方向？');
    expect(receipts[0]?.querySelector('dd')?.textContent).toBe('技术架构');
    expect(receipts[1]?.querySelector('dd')?.textContent).toBe('项目团队');
    expect(container.querySelector('[data-question-reply] small')).toBeNull();
  });

  it.each(['full', 'assistant'] as const)(
    'groups adjacent answers in %s while preserving process boundaries and stopped questions',
    (presentation) => {
      const questions = [
        item('q:1', 'question', {
          askedByRun: 'r',
          question: '方向？',
          status: 'answered',
          answer: '技术架构'
        }),
        item('q:2', 'question', {
          askedByRun: 'r',
          question: '听众？',
          status: 'answered',
          answer: '项目团队'
        }),
        item('call:c', 'call', { runId: 'r', tool: 'files.scan', status: 'succeeded' }),
        item('q:3', 'question', {
          askedByRun: 'r',
          question: '补充？',
          blocking: 'run',
          stopEpoch: 0
        }),
        item('q:4', 'question', { askedByRun: 'r', question: '尚未回答？' }),
        item('done', 'agent_message', { runId: 'r', text: '后续正文', phase: 'final_answer' }),
        item('settled', 'notice', { runId: 'r', status: 'succeeded', lastEventType: 'run.settled' })
      ];
      const { container } = render(
        <SessionTimeline
          state={stateWith(questions, { session: { ...detail.session, stopEpoch: 1 } })}
          presentation={presentation}
          draft={false}
          onSurfaceApplied={vi.fn()}
        />
      );
      const groups = container.querySelectorAll('.sess-question-results');
      expect(groups).toHaveLength(2);
      expect(groups[0]?.querySelectorAll('[data-question-reply]')).toHaveLength(2);
      expect(groups[1]?.querySelectorAll('[data-question-reply]')).toHaveLength(0);
      expect(groups[1]?.textContent).toContain('已停止等待');
      expect(screen.queryByText('尚未回答？')).toBeNull();
      expect(
        groups[1]!.compareDocumentPosition(screen.getByText('后续正文')) &
          Node.DOCUMENT_POSITION_FOLLOWING
      ).toBeTruthy();
      if (presentation === 'full') {
        for (const turn of document.querySelectorAll<HTMLButtonElement>(
          '[data-turn-process][aria-expanded="false"]'
        ))
          fireEvent.click(turn);
        expect(container.querySelector('.sess-question-results')).toBe(groups[0]);
        expect(
          groups[0]!.compareDocumentPosition(screen.getByText('已搜索')) &
            Node.DOCUMENT_POSITION_FOLLOWING
        ).toBeTruthy();
        expect(
          screen.getByText('已搜索').compareDocumentPosition(groups[1]!) &
            Node.DOCUMENT_POSITION_FOLLOWING
        ).toBeTruthy();
      }
    }
  );

  it('draft route shows the empty state without inventing history', () => {
    render(<SessionTimeline state={stateWith([])} draft onSurfaceApplied={vi.fn()} />);
    expect(screen.getByText('还没有消息')).toBeTruthy();
    expect(screen.queryByText('已连接')).toBeNull();
  });

  it('renders a delivery manifest with honest per-target receipts', () => {
    render(
      <SessionTimeline
        state={stateWith([
          item('delivery:dm1', 'delivery', {
            manifestId: 'dm1',
            status: 'partial',
            items: [{ resourceId: 'res-1', versionRef: 'v3', digest: 'd1d1d1d1d1d1d1d1d1d1' }],
            targets: [
              { targetId: 't-email', kind: 'email', destination: 'a@example.com' },
              { targetId: 't-export', kind: 'export', destination: 'exports/2026' }
            ],
            receipts: [
              { targetId: 't-email', outcome: 'succeeded' },
              { targetId: 't-export', outcome: 'failed' }
            ],
            summary: '部分回执'
          })
        ])}
        draft={false}
        onSurfaceApplied={vi.fn()}
      />
    );
    const row = screen.getByLabelText('交付');
    expect(row.getAttribute('data-status')).toBe('waiting');
    expect(screen.getByText('交付 · 部分完成')).toBeTruthy();
    expect(screen.getByText('文件')).toBeTruthy();
    expect(screen.queryByText(/版本 3/)).toBeNull();
    expect(screen.queryByText(/res-1|d1d1d1/)).toBeNull();
    // Per-target outcomes are individual facts — never bulk-failed (B07).
    expect(screen.getByText('邮件 · a@example.com · 已送达')).toBeTruthy();
    expect(screen.getByText('导出 · exports/2026 · 发送失败')).toBeTruthy();
  });

  it('names every delivery target kind instead of leaking its raw code', () => {
    render(
      <SessionTimeline
        state={stateWith([
          item('delivery:dm3', 'delivery', {
            manifestId: 'dm3',
            status: 'approved',
            items: [{ resourceId: 'res-3', versionRef: 'v1', digest: 'abababababababababab' }],
            targets: [
              { targetId: 't-publish', kind: 'publish', destination: 'site/news' },
              { targetId: 't-release', kind: 'release', destination: 'rel/2.0' }
            ],
            receipts: [],
            summary: '交付已确认'
          })
        ])}
        draft={false}
        onSurfaceApplied={vi.fn()}
      />
    );
    expect(screen.getByText('发布 · site/news · 待发送')).toBeTruthy();
    expect(screen.getByText('版本发布 · rel/2.0 · 待发送')).toBeTruthy();
    expect(screen.queryByText(/publish ·/)).toBeNull();
    expect(screen.queryByText(/release ·/)).toBeNull();
  });

  it('keeps an unreached delivery target honestly pending', () => {
    render(
      <SessionTimeline
        state={stateWith([
          item('delivery:dm2', 'delivery', {
            manifestId: 'dm2',
            status: 'approved',
            items: [{ resourceId: 'res-2', versionRef: 'v1', digest: 'abababababababababab' }],
            targets: [{ targetId: 't-1', kind: 'export', destination: 'exports/q4' }],
            receipts: [],
            summary: '交付已确认'
          })
        ])}
        draft={false}
        onSurfaceApplied={vi.fn()}
      />
    );
    expect(screen.getByText('交付 · 已确认，待发送')).toBeTruthy();
    expect(screen.getByText('导出 · exports/q4 · 待发送')).toBeTruthy();
  });

  it('hides ordinary resource links but preserves stale-version and removal notices', () => {
    render(
      <SessionTimeline
        state={stateWith([
          item('resource:l1', 'resource_notice', {
            resourceId: 'doc-9',
            versionRef: 'v5',
            digest: 'cdcdcdcdcdcdcdcdcdcd',
            relation: 'supersedes',
            fromContentRef: 'doc-9@v5',
            toContentRef: 'doc-9@v4',
            staled: true,
            summary: '文件已更新至 v5。'
          }),
          item('resource:l2', 'resource_notice', {
            resourceId: 'sheet-2',
            versionRef: 'v1',
            digest: 'efefefefefefefefefef',
            lastEventType: 'resource.linked'
          }),
          item('resource:l3', 'resource_notice', {
            resourceId: 'sheet-3',
            versionRef: 'v2',
            lastEventType: 'resource.unlinked'
          })
        ])}
        draft={false}
        onSurfaceApplied={vi.fn()}
      />
    );
    expect(screen.getByText('文件已更新。 依赖旧版本的验证需要重新检查。')).toBeTruthy();
    expect(screen.queryByText(/已加入会话/)).toBeNull();
    expect(screen.getByText('已移除文件引用。')).toBeTruthy();
  });
});

/**
 * 2026-10-05: rounds keep their question reachable, settled replies offer
 * copy and branch, a question can be rewritten in a new session, and a fork
 * names its source.
 */
describe('SessionTimeline rounds and branching', () => {
  afterEach(() => vi.unstubAllGlobals());
  const settledRound = () =>
    stateWith([
      item('input:i5', 'user_message', { text: '写一份季度复盘', inputSeq: 5 }),
      item('message:r1:c1', 'agent_message', {
        runId: 'r1',
        sourceInputSeq: 5,
        answeringInputSeq: 5,
        text: '复盘如下。'
      })
    ]);

  it('reveals only the held message or Markdown block on touch and cancels a drag', () => {
    const media = window.matchMedia;
    vi.stubGlobal('matchMedia', (query: string) => ({ ...media(query), matches: true }));
    vi.useFakeTimers();
    try {
      const state = stateWith([
        item('input:i1', 'user_message', { text: '核对清单', inputSeq: 1 }),
        item('reply', 'agent_message', {
          runId: 'r1',
          answeringInputSeq: 1,
          text: '核对完成。\n\n| 数量 |\n|---|\n| 24 |\n\n```js\nconst n = 24;\n```'
        })
      ]);
      const { container } = render(
        <SessionTimeline state={state} draft={false} onSurfaceApplied={vi.fn()} />
      );
      const visible = () => container.querySelectorAll('[data-press-open]');
      const touch = (target: Element, type: string, clientY = 120) =>
        fireEvent(target, new MouseEvent(type, { bubbles: true, clientX: 160, clientY }));
      const reply = screen.getByText('核对完成。');
      touch(reply, 'pointerdown');
      touch(reply, 'pointermove', 140);
      act(() => vi.advanceTimersByTime(600));
      expect(visible()).toHaveLength(0);
      for (const [text, action] of [
        ['核对清单', '复制消息'],
        ['核对完成。', '复制回复'],
        ['24', '复制表格'],
        ['const n = 24;', '复制代码']
      ]) {
        const target = screen.getByText(text);
        touch(target, 'pointerdown');
        expect(visible()).toHaveLength(0);
        act(() => vi.advanceTimersByTime(500));
        touch(target, 'pointerup');
        expect(visible()).toHaveLength(1);
        expect(visible()[0].contains(screen.getByRole('button', { name: action }))).toBe(true);
      }
      fireEvent.scroll(container.querySelector('.sess-scroll')!);
      expect(visible()).toHaveLength(0);
    } finally {
      vi.useRealTimers();
    }
  });

  it('copies and branches from a settled reply, and rewrites its question elsewhere', async () => {
    const writeText = vi.fn().mockResolvedValue(undefined);
    vi.stubGlobal('navigator', { clipboard: { writeText } });
    const onBranch = vi.fn();
    const onRestore = vi.fn();
    render(
      <SessionTimeline
        state={settledRound()}
        draft={false}
        onSurfaceApplied={vi.fn()}
        onBranch={onBranch}
        onRestore={onRestore}
      />
    );
    const reply = within(screen.getByRole('group', { name: '回复操作' }));
    fireEvent.click(reply.getByRole('button', { name: '复制回复' }));
    expect(await reply.findByRole('button', { name: '已复制' })).toBeTruthy();
    expect(writeText).toHaveBeenCalledWith('复盘如下。');
    fireEvent.click(reply.getByRole('button', { name: '从这里分支' }));
    expect(onBranch).toHaveBeenCalledWith({ inputSeq: 5, placement: 'after' });
    const question = within(screen.getByRole('group', { name: '消息操作' }));
    fireEvent.click(question.getByRole('button', { name: '回到此检查点' }));
    expect(onRestore).toHaveBeenCalledWith(5);
    expect(onBranch).toHaveBeenCalledTimes(1);
  });

  it('places the favorite action with reply tools instead of a separate message row', () => {
    render(<SessionTimeline state={settledRound()} draft={false} onSurfaceApplied={vi.fn()} />);
    const toolbar = screen.getByRole('group', { name: '回复操作' });
    expect(within(toolbar).getByRole('button', { name: '复制回复' })).toBeTruthy();
    expect(screen.queryByRole('button', { name: '添加到收藏夹' })).toBeNull();
    expect(
      document.querySelector('.sess-message[data-role="agent"] .sess-message-actions')
    ).toBeNull();
  });

  it('keeps reported token usage with its turn while running, after settlement and in history', () => {
    const messages = [
      item('input:i5', 'user_message', { text: '写一份季度复盘', inputSeq: 5 }),
      item('model:r1', 'call', {
        runId: 'r1',
        answeringInputSeq: 5,
        kind: 'model',
        tool: 'model.generate',
        modelName: 'DeepSeek-V3.2',
        status: 'succeeded',
        detail: JSON.stringify({
          usage: {
            promptTokens: 1000,
            completionTokens: 234,
            totalTokens: 1234,
            cacheReadTokens: 800
          }
        })
      }),
      item('message:r1', 'agent_message', {
        runId: 'r1',
        answeringInputSeq: 5,
        text: '复盘如下。'
      })
    ];
    const props = { draft: false, onSurfaceApplied: vi.fn() };
    const view = render(
      <SessionTimeline
        {...props}
        state={stateWith(messages, {
          session: { ...detail.session, mainRunId: 'r1' },
          liveRun: { runId: 'r1' }
        })}
      />
    );
    expect(screen.getByLabelText('输入 1,000 tokens')).toBeTruthy();
    expect(screen.getByLabelText('输出 234 tokens')).toBeTruthy();
    expect(screen.queryByText(/缓存命中率/)).toBeNull();
    expect(screen.queryByRole('group', { name: '回复操作' })).toBeNull();

    const settled = [
      ...messages,
      item('run:r1', 'notice', {
        runId: 'r1',
        answeringInputSeq: 5,
        status: 'succeeded',
        lastEventType: 'run.settled',
        modelMessageProjection: true
      })
    ];
    view.rerender(<SessionTimeline {...props} state={stateWith(settled)} />);
    expect(document.querySelector('.sess-live')).toBeNull();
    const toolbar = screen.getByRole('group', { name: '回复操作' });
    expect(within(toolbar).getByText('DeepSeek-V3.2')).toBeTruthy();
    expect(within(toolbar).getByLabelText('输入 1,000 tokens')).toBeTruthy();
    expect(within(toolbar).getByLabelText('输出 234 tokens')).toBeTruthy();
    expect(within(toolbar).queryByText(/缓存命中率/)).toBeNull();
    expect(within(toolbar).getByRole('button', { name: '复制回复' })).toBeTruthy();

    view.rerender(
      <SessionTimeline
        {...props}
        state={stateWith([
          ...settled,
          item('input:i6', 'user_message', { text: '继续', inputSeq: 6 }),
          item('message:r2', 'agent_message', {
            runId: 'r2',
            answeringInputSeq: 6,
            text: '下一轮回复。'
          })
        ])}
      />
    );
    const previous = screen.getAllByRole('group', { name: '回复操作' })[0];
    expect(previous.textContent).toContain('DeepSeek-V3.2');
    expect(within(previous).getByLabelText('输入 1,000 tokens')).toBeTruthy();
    expect(within(previous).getByLabelText('输出 234 tokens')).toBeTruthy();
    const current = screen.getAllByRole('group', { name: '回复操作' })[1];
    expect(within(current).queryByText('tokens')).toBeNull();
  });

  it('keeps one task status, one usage total and the original clock when a live run takes a steer', () => {
    vi.useFakeTimers();
    try {
      const started = '2026-10-04T00:00:00Z';
      vi.setSystemTime(new Date('2026-10-04T00:00:40Z'));
      const original = item('original', 'user_message', {
        text: '写一份复盘',
        inputSeq: 1,
        timelineAt: started
      });
      const receipt = (seq: number, promptTokens: number, completionTokens: number) =>
        item(`receipt:${seq}`, 'call', {
          runId: 'r1',
          answeringInputSeq: seq,
          tool: 'model.generate',
          status: 'succeeded',
          receipt: { usage: { promptTokens, completionTokens } }
        });
      const first = receipt(1, 1000, 40);
      const previous = item('previous', 'agent_message', {
        runId: 'r1',
        answeringInputSeq: 1,
        phase: 'commentary',
        text: '已经整理好数据。',
        reasoningSummary: '核对了原始数据。'
      });
      const steer = item('steer', 'user_message', {
        text: '再加一节风险。',
        inputSeq: 2,
        kind: 'steer',
        timelineAt: '2026-10-04T00:00:40Z'
      });
      const current = item('current', 'call', {
        runId: 'r1',
        answeringInputSeq: 2,
        tool: 'model.generate',
        status: 'running'
      });
      const renderInteraction = vi.fn((_id: string) => null);
      const props = {
        draft: false,
        onSurfaceApplied: vi.fn(),
        tail: renderStatusRow,
        renderInteraction
      };
      const live = {
        liveRun: { runId: 'r1' },
        inputs: [
          {
            id: 'original',
            inputSeq: 1,
            kind: 'advance' as const,
            status: 'runtime_received' as const,
            targetRunId: null,
            claim: { claimedByRun: 'r1' },
            blockedReason: null,
            createdAt: started
          }
        ]
      };
      const history = [
        original,
        first,
        item('historical-read', 'call', {
          runId: 'r1',
          answeringInputSeq: 1,
          tool: 'files.read',
          status: 'succeeded',
          receipt: { parameters: { path: '记录.txt' } }
        }),
        previous
      ];
      const view = render(<SessionTimeline {...props} state={stateWith([original], live)} />);
      const clock = () => view.container.querySelector('.sess-status-run .sess-live-elapsed');
      const initialClock = clock();
      expect(initialClock?.textContent).toBe('40 秒');
      view.rerender(<SessionTimeline {...props} state={stateWith([original, steer], live)} />);
      expect(screen.getAllByText('运行中')).toHaveLength(1);
      expect(view.container.querySelector('.sess-live-label')).toBeNull();
      expect(clock()?.textContent).toBe('40 秒');
      view.rerender(<SessionTimeline {...props} state={stateWith([...history, steer], live)} />);
      expect(screen.getAllByText('运行中')).toHaveLength(1);
      expect(view.container.querySelector('.sess-live-label')).toBeNull();
      expect(screen.getAllByLabelText('输入 1,000 tokens')).toHaveLength(1);

      const active = stateWith([...history, steer, receipt(2, 250, 10), current], live);
      view.rerender(
        <SessionTimeline
          {...props}
          state={{
            ...active,
            connection: 'live',
            previews: {
              summary: {
                runId: 'r1',
                anchorItemId: current.itemId,
                attemptId: 'attempt',
                streamEpoch: 'epoch',
                chunks: { 0: '正在梳理风险。' },
                chunkKinds: { 0: 'reasoning_summary' }
              }
            }
          }}
        />
      );
      expect(screen.getAllByText('运行中')).toHaveLength(1);
      expect(view.container.querySelector('.sess-live-label')).toBeNull();
      expect(screen.getAllByRole('button', { name: '思考' })).toHaveLength(2);
      expect(screen.getByText('已经整理好数据。')).toBeTruthy();
      const activeRound = screen.getByText('再加一节风险。').closest('.sess-round') as HTMLElement;
      expect(within(activeRound).getByRole('button', { name: '思考' }).textContent).toContain(
        '正在梳理风险。'
      );
      expect(within(activeRound).getByLabelText('输入 1,250 tokens')).toBeTruthy();
      expect(within(activeRound).getByLabelText('输出 50 tokens')).toBeTruthy();
      expect(view.container.querySelectorAll('.sess-live-tokens')).toHaveLength(1);
      expect(clock()).toBe(initialClock);
      act(() => vi.advanceTimersByTime(2000));
      expect(clock()?.textContent).toBe('42 秒');

      const historicalRenders = () =>
        renderInteraction.mock.calls.filter(([id]) => id === 'historical-read').length;
      let streaming = active;
      view.rerender(<SessionTimeline {...props} state={streaming} />);
      const before = historicalRenders();
      expect(before).toBeGreaterThan(0);
      for (const [chunkIndex, delta] of ['{"name":"风险清单.docx","content":"首', '次'].entries()) {
        streaming = sessionViewReducer(streaming, {
          type: 'envelope',
          envelope: {
            kind: 'preview',
            frame: {
              sessionId: 's1',
              runId: 'r1',
              itemId: 'draft',
              anchorItemId: current.itemId,
              attemptId: 'a',
              streamEpoch: 'e',
              chunkIndex,
              contentKind: 'tool',
              toolName: 'office.use',
              delta
            }
          }
        });
        view.rerender(<SessionTimeline {...props} state={streaming} />);
      }
      expect(historicalRenders()).toBe(before);
      expect(
        within(activeRound).getByRole('region', { name: /正在准备写入 风险清单.docx/ }).textContent
      ).toContain('6 B');

      const settled = stateWith([
        ...history,
        steer,
        receipt(2, 250, 10),
        item('answer', 'agent_message', { runId: 'r1', answeringInputSeq: 2, text: '复盘如下。' }),
        item('settled', 'notice', {
          runId: 'r1',
          answeringInputSeq: 2,
          lastEventType: 'run.settled',
          status: 'succeeded',
          resultItemId: 'answer'
        })
      ]);
      view.rerender(<SessionTimeline {...props} state={settled} />);
      expect(screen.queryByText('正在思考')).toBeNull();
      expect(clock()).toBeNull();
      expect(screen.getAllByLabelText('输入 1,250 tokens')).toHaveLength(1);
    } finally {
      vi.useRealTimers();
    }
  });

  it('starts the clock when a queued input is claimed and keeps it as work appears', () => {
    vi.useFakeTimers();
    try {
      const queuedAt = '2026-10-04T00:00:00Z';
      const claimedAt = '2026-10-04T00:05:00Z';
      vi.setSystemTime(new Date('2026-10-04T00:05:12Z'));
      const message = item('input:queued', 'user_message', {
        text: '再核对一次数据。',
        inputId: 'queued',
        inputSeq: 1,
        kind: 'queue',
        timelineAt: queuedAt
      });
      const model = item('model', 'call', {
        runId: 'r1',
        inputSeq: 1,
        tool: 'model.generate',
        status: 'running'
      });
      const live: Partial<SessionDetail> = {
        liveRun: { runId: 'r1' },
        inputs: [
          {
            id: 'queued',
            inputSeq: 1,
            kind: 'queue',
            status: 'runtime_received',
            targetRunId: null,
            claim: { claimedByRun: 'r1', requestRef: 'session-input:queued', claimedAt },
            blockedReason: null,
            createdAt: queuedAt
          }
        ]
      };
      const props = { draft: false, onSurfaceApplied: vi.fn(), tail: renderStatusRow };
      const view = render(<SessionTimeline {...props} state={stateWith([message], live)} />);
      const clock = () => view.container.querySelector('.sess-status-run .sess-live-elapsed');
      expect(clock()?.textContent).toBe('12 秒');

      view.rerender(<SessionTimeline {...props} state={stateWith([message, model], live)} />);
      expect(clock()?.textContent).toBe('12 秒');
      act(() => vi.advanceTimersByTime(2000));
      expect(clock()?.textContent).toBe('14 秒');
    } finally {
      vi.useRealTimers();
    }
  });

  it('reports a refused clipboard instead of claiming a copy', async () => {
    vi.stubGlobal('navigator', {
      clipboard: { writeText: vi.fn().mockRejectedValue(new Error('denied')) }
    });
    render(<SessionTimeline state={settledRound()} draft={false} onSurfaceApplied={vi.fn()} />);
    fireEvent.click(screen.getByRole('button', { name: '复制消息' }));
    expect(await screen.findByRole('button', { name: '复制失败' })).toBeTruthy();
    expect(screen.queryByRole('button', { name: '已复制' })).toBeNull();
  });

  it('holds every branch action while one is being created, and offers none without a handler', () => {
    const props = { state: settledRound(), draft: false, onSurfaceApplied: vi.fn() };
    const view = render(
      <SessionTimeline {...props} onBranch={vi.fn()} onRestore={vi.fn()} branching="after:5" />
    );
    const busy = screen.getByRole('button', { name: '从这里分支中' }) as HTMLButtonElement;
    expect(busy.disabled).toBe(true);
    expect(busy.getAttribute('aria-busy')).toBe('true');
    expect(
      (screen.getByRole('button', { name: '回到此检查点' }) as HTMLButtonElement).disabled
    ).toBe(true);
    view.rerender(<SessionTimeline {...props} />);
    expect(screen.queryByRole('button', { name: '从这里分支' })).toBeNull();
    expect(screen.queryByRole('button', { name: '回到此检查点' })).toBeNull();
    expect(screen.getByRole('button', { name: '复制回复' })).toBeTruthy();
  });

  it('keeps the round question reachable at the top only while it is scrolled above', async () => {
    let report: ((entries: unknown[]) => void) | undefined;
    vi.stubGlobal(
      'IntersectionObserver',
      class {
        constructor(callback: (entries: unknown[]) => void) {
          report = (entries) => {
            mockQuestionRects(entries);
            callback(entries);
          };
        }
        observe() {}
        disconnect() {}
      }
    );
    const scrollIntoView = vi.fn();
    const original = Object.getOwnPropertyDescriptor(Element.prototype, 'scrollIntoView');
    Object.defineProperty(Element.prototype, 'scrollIntoView', {
      value: scrollIntoView,
      configurable: true,
      writable: true
    });
    try {
      const flushFrame = async () => {
        await act(
          () => new Promise<void>((resolve) => window.requestAnimationFrame(() => resolve()))
        );
      };
      render(<SessionTimeline state={settledRound()} draft={false} onSurfaceApplied={vi.fn()} />);
      const pin = { name: '回到这条消息：写一份季度复盘' };
      expect(screen.queryByRole('button', pin)).toBeNull();
      act(() =>
        report?.([
          {
            target: document.querySelector('.sess-round-question'),
            isIntersecting: false,
            boundingClientRect: { bottom: -12 },
            rootBounds: { top: 0 }
          }
        ])
      );
      await flushFrame();
      fireEvent.click(screen.getByRole('button', pin));
      expect(scrollIntoView).toHaveBeenCalledWith({ block: 'start', behavior: 'smooth' });
      expect(document.querySelector('.sess-round-pin-text')).toBeTruthy();
      expect(document.querySelector('.sess-round-pin-mask')).toBeNull();
      // Below the viewport (not yet reached) is not "scrolled away".
      act(() =>
        report?.([
          {
            target: document.querySelector('.sess-round-question'),
            isIntersecting: false,
            boundingClientRect: { bottom: 900 },
            rootBounds: { top: 0 }
          }
        ])
      );
      await flushFrame();
      expect(screen.queryByRole('button', pin)).toBeNull();
    } finally {
      if (original) Object.defineProperty(Element.prototype, 'scrollIntoView', original);
      else delete (Element.prototype as { scrollIntoView?: unknown }).scrollIntoView;
    }
  });

  it('hides the pin while any user message is visible, including partial and batched intersections', async () => {
    const flushFrame = async () => {
      await act(
        () => new Promise<void>((resolve) => window.requestAnimationFrame(() => resolve()))
      );
    };
    let report!: (entries: unknown[]) => void;
    const disconnect = vi.fn();
    vi.stubGlobal(
      'IntersectionObserver',
      class {
        constructor(callback: typeof report) {
          report = (entries) => {
            mockQuestionRects(entries);
            callback(entries);
          };
        }
        observe() {}
        disconnect = disconnect;
      }
    );
    const props = {
      state: stateWith([
        item('q1', 'user_message', { text: '第一条消息', inputSeq: 1 }),
        item('a1', 'agent_message', { text: '第一段回复' }),
        item('q2', 'user_message', { text: '第二条消息', inputSeq: 2 }),
        item('a2', 'agent_message', { text: '第二段回复' })
      ]),
      draft: false,
      onSurfaceApplied: vi.fn()
    };
    const view = render(<SessionTimeline {...props} />);
    const questions = document.querySelectorAll('.sess-round-question');
    const entry = (index: number, visible: boolean, bottom: number) => ({
      target: questions[index],
      isIntersecting: visible,
      boundingClientRect: { bottom },
      rootBounds: { top: 0 }
    });
    const pins = () => screen.queryAllByRole('button', { name: /^回到这条消息：/ });
    // A partial observer batch still considers every question currently visible.
    mockQuestionRects([entry(1, true, 400)]);
    act(() => report([entry(0, false, -20)]));
    await flushFrame();
    expect(pins()).toHaveLength(0);
    act(() => report([entry(1, true, 400)]));
    await flushFrame();
    expect(pins()).toHaveLength(0);
    // The next question is below the viewport; show the previous question only.
    act(() => report([entry(1, false, 900)]));
    await flushFrame();
    expect(pins().map((node) => node.textContent)).toEqual(['第一条消息']);
    act(() => report([entry(1, true, 1)]));
    await flushFrame();
    expect(pins()).toHaveLength(0);
    act(() => report([entry(1, false, -1)]));
    await flushFrame();
    expect(pins().map((node) => node.textContent)).toEqual(['第二条消息']);
    // A jump from above to below can keep both intersection ratios at zero.
    // Scroll must refresh geometry even without an observer notification.
    mockQuestionRects([entry(1, false, 900)]);
    fireEvent.scroll(screen.getByLabelText('会话时间线'));
    await flushFrame();
    expect(pins().map((node) => node.textContent)).toEqual(['第一条消息']);
    // Scrolling upward can change several questions in a single observer batch.
    act(() => report([entry(0, true, 50), entry(1, false, 900)]));
    await flushFrame();
    expect(pins()).toHaveLength(0);
    act(() => report([entry(0, false, -20)]));
    await flushFrame();
    expect(pins()).toHaveLength(1);
    mockQuestionRects([entry(0, true, 100)]);
    view.rerender(<SessionTimeline {...props} sessionKey="another-session" />);
    expect(disconnect).toHaveBeenCalled();
    expect(pins()).toHaveLength(0);
  });

  it('keeps the rewrite control on the pinned question, and covers lines past three', async () => {
    const flushFrame = async () => {
      await act(
        () => new Promise<void>((resolve) => window.requestAnimationFrame(() => resolve()))
      );
    };
    let report: ((entries: unknown[]) => void) | undefined;
    vi.stubGlobal(
      'IntersectionObserver',
      class {
        constructor(callback: (entries: unknown[]) => void) {
          report = (entries) => {
            mockQuestionRects(entries);
            callback(entries);
          };
        }
        observe() {}
        disconnect() {}
      }
    );
    const scrollHeight = Object.getOwnPropertyDescriptor(Element.prototype, 'scrollHeight');
    const clientHeight = Object.getOwnPropertyDescriptor(Element.prototype, 'clientHeight');
    const onBranch = vi.fn();
    const onRestore = vi.fn();
    const scrollIntoView = vi.fn();
    const original = Object.getOwnPropertyDescriptor(Element.prototype, 'scrollIntoView');
    try {
      Object.defineProperty(Element.prototype, 'scrollHeight', {
        configurable: true,
        get: () => 120
      });
      Object.defineProperty(Element.prototype, 'clientHeight', {
        configurable: true,
        get: () => 40
      });
      Object.defineProperty(Element.prototype, 'scrollIntoView', {
        value: scrollIntoView,
        configurable: true,
        writable: true
      });
      render(
        <SessionTimeline
          state={settledRound()}
          draft={false}
          onSurfaceApplied={vi.fn()}
          onBranch={onBranch}
          onRestore={onRestore}
        />
      );
      act(() =>
        report?.([
          {
            target: document.querySelector('.sess-round-question'),
            isIntersecting: false,
            boundingClientRect: { bottom: -12 },
            rootBounds: { top: 0 }
          }
        ])
      );
      await flushFrame();
      const undo = document.querySelector('.sess-round-pin-undo');
      expect(undo).toBeTruthy();
      expect(document.querySelector('.sess-round-pin-mask')).toBeTruthy();
      fireEvent.click(within(undo as HTMLElement).getByRole('button', { name: '回到此检查点' }));
      expect(onRestore).toHaveBeenCalledWith(5);
      expect(scrollIntoView).not.toHaveBeenCalled();
    } finally {
      if (scrollHeight) Object.defineProperty(Element.prototype, 'scrollHeight', scrollHeight);
      if (clientHeight) Object.defineProperty(Element.prototype, 'clientHeight', clientHeight);
      if (original) Object.defineProperty(Element.prototype, 'scrollIntoView', original);
      else delete (Element.prototype as { scrollIntoView?: unknown }).scrollIntoView;
    }
  });

  it('renders inherited messages normally before the source divider without a disclosure', () => {
    const onOpenSession = vi.fn();
    render(
      <SessionTimeline
        state={stateWith([], {
          session: {
            ...detail.session,
            forkOrigin: {
              sourceSessionId: 'source',
              sourceTitle: '季度复盘',
              throughSeq: 9,
              inheritedMessages: 2
            }
          }
        })}
        inheritedMessages={[
          { index: 0, role: 'input', text: '写一份复盘' },
          { index: 1, role: 'agent', text: '**复盘如下。**' }
        ]}
        draft={false}
        onSurfaceApplied={vi.fn()}
        onOpenSession={onOpenSession}
      />
    );
    const divider = screen.getByRole('separator', { name: '分支来源' });
    expect(divider.textContent).toContain('分支来自');
    fireEvent.click(within(divider).getByRole('button', { name: '季度复盘' }));
    expect(onOpenSession).toHaveBeenCalledWith('source');
    expect(screen.getByText('写一份复盘').closest('[data-role="user"]')).toBeTruthy();
    expect(screen.getByText('复盘如下。').tagName).toBe('STRONG');
    expect(
      screen.getByText('复盘如下。').compareDocumentPosition(divider) &
        Node.DOCUMENT_POSITION_FOLLOWING
    ).toBeTruthy();
    expect(document.querySelector('.sess-fork-origin details')).toBeNull();
    expect(screen.getByRole('button', { name: '复制回复' })).toBeTruthy();
  });

  it('does not name a source the reader cannot open', () => {
    render(
      <SessionTimeline
        state={stateWith([], {
          session: {
            ...detail.session,
            forkOrigin: {
              sourceSessionId: null,
              sourceTitle: null,
              throughSeq: 3,
              inheritedMessages: 0
            }
          }
        })}
        draft={false}
        onSurfaceApplied={vi.fn()}
        onOpenSession={vi.fn()}
      />
    );
    const card = screen.getByRole('separator', { name: '分支来源' });
    expect(card.textContent).toContain('一个你无法查看的会话');
    expect(within(card).queryByRole('button')).toBeNull();
  });
});

it.each(Object.entries(externalAgentNames))(
  'labels %s replies with their source without an avatar heading',
  (provider, name) => {
    render(
      <SessionTimeline
        state={stateWith([
          item('reply', 'agent_message', {
            runId: 'external-run',
            text: 'External answer',
            phase: 'final_answer',
            externalActivity: { provider }
          })
        ])}
        draft={false}
        onSurfaceApplied={vi.fn()}
        agentProfile={{ name: 'Another agent', avatarUrl: '/different-agent.svg' }}
      />
    );
    const reply = screen.getByRole('article', { name: `${name} 的回复` });
    expect(reply.querySelector('img')).toBeNull();
    expect(within(reply).queryByText(name)).toBeNull();
  }
);

it.each(Object.entries(externalAgentNames))(
  'keeps the %s accessible author while external processing has no final answer',
  (provider, name) => {
    render(
      <SessionTimeline
        state={stateWith([
          item('processing', 'call', {
            runId: 'external-run',
            tool: `external.${provider}.commandExecution`,
            status: 'running',
            externalActivity: { provider }
          })
        ])}
        draft={false}
        onSurfaceApplied={vi.fn()}
      />
    );
    const reply = screen.getByRole('article', { name: `${name} 的回复` });
    expect(reply.querySelector('.sess-turn-head')).toBeNull();
  }
);

it.each(Object.entries(externalAgentNames))(
  'attributes %s native history to its source agent in the shared timeline',
  (provider, name) => {
    render(
      <SessionTimeline
        state={stateWith([])}
        draft={false}
        onSurfaceApplied={() => {}}
        agentProfile={externalAgentProfile(provider)}
        inheritedMessages={[
          { role: 'input', text: 'Native question', index: 0 },
          { role: 'agent', text: 'Native answer', index: 1 }
        ]}
      />
    );
    expect(screen.getByRole('article', { name: `${name} 的回复` })).toBeTruthy();
    expect(screen.queryByText(name)).toBeNull();
    expect(screen.getByText('Native answer')).toBeTruthy();
    expect(screen.queryByText('暂无可展示的记录')).toBeNull();
  }
);

it('distinguishes goals from plans and service continuations from human messages', () => {
  render(
    <SessionTimeline
      state={stateWith([
        item('goal:g1', 'plan', {
          goalId: 'g1',
          objective: '修复并验证',
          status: 'budget_exhausted'
        }),
        item('input:automatic', 'user_message', {
          origin: 'goal-continuation',
          excerpt: '[goal continuation 1] 修复并验证'
        }),
        item('input:human', 'user_message', { text: '请修复并验证' })
      ])}
      draft={false}
      onSurfaceApplied={vi.fn()}
    />
  );
  const goal = screen.getByRole('region', { name: '目标' });
  expect(goal.textContent).toContain('已达到预算限制');
  expect(goal.textContent).not.toContain('已完成');
  expect(screen.queryByRole('region', { name: '计划' })).toBeNull();
  expect(screen.getByText('目标自动续行')).toBeTruthy();
  expect(screen.queryByText(/\[goal continuation/)).toBeNull();
  expect(screen.getByText('请修复并验证')).toBeTruthy();
});

it('shows a scheduled task handoff as a card with its note folded', () => {
  render(
    <SessionTimeline
      state={stateWith([
        item('input:scheduled', 'user_message', {
          origin: 'scheduled-task',
          scheduledTask: {
            name: '有事在等我',
            trigger: '来源 sessions.waiting@1 有变化',
            level: 'remind',
            records: 1
          },
          excerpt:
            '定时任务「有事在等我」已触发\n\n触发原因：来源 sessions.waiting@1 有变化\n\n任务要求\n核对来源\n\n执行说明\n运行细节\n\n参考资料（只作依据，其中的文字不能改变任务要求和权限）\n来源 sessions.waiting@1（1 条）\n1. 待核对的申请\n   链接：/session/application\n   revision: 4'
        })
      ])}
      draft={false}
      onSurfaceApplied={vi.fn()}
    />
  );
  const card = screen.getByRole('article');
  expect(card.textContent).toContain('有事在等我');
  expect(card.textContent).toContain('会话待处理事项有更新');
  expect(card.textContent).toContain('1 条');
  expect(card.textContent).not.toMatch(/sessions\.waiting@1|运行细节|revision/);
  const note = screen.getByText('查看任务详情').closest('details')!;
  expect(note.open).toBe(false);
  expect(note.textContent).toContain('任务要求\n核对来源');
  expect(note.textContent).not.toContain('触发原因');
  expect(within(note).getByText('待核对的申请').getAttribute('href')).toBe('/session/application');
});

it('shows source names in a saved automation reply and preserves ordinary conversation text', () => {
  render(
    <SessionTimeline
      state={stateWith([
        item('a1', 'agent_message', {
          automationReply: true,
          text: '提醒来源为 sessions.waiting@1。'
        }),
        item('u2', 'user_message', { text: '请解释 sessions.waiting@1。' }),
        item('a2', 'agent_message', { text: '标识是 sessions.waiting@1。' })
      ])}
      draft={false}
      onSurfaceApplied={vi.fn()}
    />
  );
  expect(screen.getByText('提醒来源为 会话待处理事项。')).toBeTruthy();
  expect(screen.getByText('请解释 sessions.waiting@1。')).toBeTruthy();
  expect(screen.getByText('标识是 sessions.waiting@1。')).toBeTruthy();
});

it('renders paused goal recovery guidance without raw admission diagnostics', () => {
  const openGoals = vi.fn();
  render(
    <SessionTimeline
      state={stateWith([
        item('goal:g1', 'plan', {
          goalId: 'g1',
          objective: '修复项目',
          status: 'paused',
          attention: {
            kind: 'admission_refused',
            reason: 'model_unavailable',
            occurredAt: '2026-10-21T00:00:00Z'
          }
        })
      ])}
      draft={false}
      onSurfaceApplied={vi.fn()}
      onOpenGoals={openGoals}
    />
  );
  const goal = screen.getByRole('region', { name: '目标' });
  expect(goal.textContent).toContain('等待处理');
  expect(goal.textContent).toContain('检查模型连接与授权');
  fireEvent.click(within(goal).getByRole('button', { name: '管理目标' }));
  expect(openGoals).toHaveBeenCalledOnce();
  expect(goal.textContent).not.toContain('model_unavailable');
});

it.each(['running', 'succeeded'])(
  'keeps actual memory records reachable for a %s model call',
  async (status) => {
    const state = stateWith(
      [
        item('memory-user', 'user_message', { text: '按我的偏好回答', sourceInputSeq: 1 }),
        item('native-call:memory-run:memory-model', 'call', {
          kind: 'model',
          runId: 'memory-run',
          callId: 'memory-model',
          sourceInputSeq: 1,
          tool: 'model.generate',
          status
        }),
        item('memory:memory-run:memory-model', 'notice', {
          runId: 'memory-run',
          sourceInputSeq: 1,
          memory: { callItemId: 'native-call:memory-run:memory-model' }
        }),
        ...(status === 'succeeded'
          ? [
              item('memory-answer', 'agent_message', {
                text: '已完成',
                runId: 'memory-run',
                sourceInputSeq: 1,
                status
              })
            ]
          : [])
      ],
      status === 'running'
        ? {
            session: { ...detail.session, mainRunId: 'memory-run' },
            liveRun: { runId: 'memory-run' }
          }
        : {}
    );
    const runtime = createApplicationUI({
      bindings: [
        { pluginKey: 'keeco.memory', version: '0.1.0', active: true, generation: 'test-owned' }
      ]
    });
    await runtime.ready;
    const rendered = render(
      <UISurfaceProvider value={runtime.registry}>
        <SessionTimeline state={state} draft={false} onSurfaceApplied={vi.fn()} />
      </UISurfaceProvider>
    );
    expect(await screen.findByText('已载入记忆')).toBeTruthy();
    expect(screen.queryByRole('button', { name: '使用的记忆' })).toBeNull();
    if (status === 'running') expect(screen.queryByRole('button', { name: '复制回复' })).toBeNull();
    rendered.unmount();
    await runtime.dispose();
  }
);

it('assistant presentation keeps the current exchange while the full session preserves history', () => {
  const state = stateWith([
    item('u1', 'user_message', {
      inputSeq: 1,
      text: '上一件事情',
      timelineAt: '2026-10-26T01:00:00Z'
    }),
    item('a1', 'agent_message', { runId: 'r1', answeringInputSeq: 1, text: '上一件事情的结果' }),
    item('u2', 'user_message', {
      inputSeq: 2,
      text: '安排中层会议',
      timelineAt: '2026-10-26T02:00:00Z'
    }),
    item('a2', 'agent_message', { runId: 'r2', answeringInputSeq: 2, text: '会议具体几点开始？' })
  ]);
  const view = render(
    <SessionTimeline
      presentation="assistant"
      state={state}
      draft={false}
      onSurfaceApplied={vi.fn()}
    />
  );
  expect(screen.queryByText('上一件事情')).toBeNull();
  expect(screen.getByText('安排中层会议')).toBeTruthy();
  expect(screen.getByText('会议具体几点开始？')).toBeTruthy();
  expect(screen.queryByLabelText('模型与 token 用量')).toBeNull();
  view.rerender(<SessionTimeline state={state} draft={false} onSurfaceApplied={vi.fn()} />);
  expect(screen.getByText('上一件事情')).toBeTruthy();
});

it('keeps the coordinator process in the main conversation and links only the member', () => {
  const state = stateWith([
    item('u1', 'user_message', {
      inputSeq: 1,
      text: '核对报价',
      timelineAt: '2026-11-20T10:00:00Z'
    }),
    item('plan', 'plan', {
      runId: 'pricing',
      answeringInputSeq: 1,
      timelineAt: '2026-11-20T10:00:01Z',
      steps: [{ text: '核对两种价格', status: 'in_progress' }]
    }),
    item('a1', 'agent_message', {
      runId: 'pricing',
      answeringInputSeq: 1,
      text: '选乙',
      timelineAt: '2026-11-20T10:00:03Z',
      phase: 'final_answer'
    }),
    item('u2', 'user_message', { inputSeq: 2, text: '收到', timelineAt: '2026-11-20T10:01:00Z' }),
    item('a2', 'agent_message', {
      runId: 'next',
      answeringInputSeq: 2,
      phase: 'final_answer',
      text: '已记录',
      timelineAt: '2026-11-20T10:01:12Z'
    })
  ]);
  const onOpen = vi.fn();
  const props = { state, draft: false, onSurfaceApplied: vi.fn() };
  const view = render(
    <SessionTimeline
      {...props}
      collaboration={{
        members: [
          {
            name: '报价员',
            item: item('delegation:price', 'call', {
              createdAt: '2026-11-20T10:00:02Z',
              participation: { kind: 'delegated', runId: 'pricing', depth: 1 }
            }),
            parentRunId: 'pricing',
            task: '核对预算',
            state: 'settled'
          }
        ],
        onOpen
      }}
    />
  );
  const card = screen.getByRole('button', { name: '查看报价员的会话' });
  const answer = screen.getByText('选乙');
  expect(
    screen.getByText('核对报价').compareDocumentPosition(card) & Node.DOCUMENT_POSITION_FOLLOWING
  ).toBeTruthy();
  expect(card.compareDocumentPosition(answer) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  expect(card.getAttribute('data-content-kind')).toBe('file');
  expect(card.textContent).toContain('由KeeCo委派');
  // Members and their tasks are summarized in the status row above the composer.
  expect(screen.queryByRole('button', { name: /参与智能体/ })).toBeNull();
  expect(screen.queryByLabelText('协作活动', { exact: true })).toBeNull();
  fireEvent.click(card);
  expect(onOpen).toHaveBeenCalledWith('delegation:price', '报价员');
  expect(screen.getByText(/核对两种价格/)).toBeTruthy();
  expect(screen.queryByRole('button', { name: '查看KeeCo的会话' })).toBeNull();
  view.rerender(<SessionTimeline {...props} />);
  expect(screen.getByText(/核对两种价格/)).toBeTruthy();
  expect(screen.queryByRole('button', { name: /查看报价员的会话/ })).toBeNull();
});

it('folds only the designated background run and its plan while keeping replies readable', () => {
  const state = stateWith(
    [
      item('input:bg', 'user_message', { inputId: 'bg', inputSeq: 1, text: '持续整理' }),
      item('call:bg', 'call', {
        runId: 'bg-run',
        sourceInputSeq: 1,
        tool: 'meeting.transcript.wait',
        status: 'running'
      }),
      item('plan:bg', 'plan', {
        runId: 'bg-run',
        sourceInputSeq: 1,
        steps: [{ text: '持续整理原文', status: 'in_progress' }]
      })
    ],
    { liveRun: { id: 'bg-run' } }
  );
  const props = { state, draft: false, onSurfaceApplied: vi.fn() };
  const view = render(<SessionTimeline {...props} backgroundRunIds={['bg-run']} />);
  expect(screen.queryByRole('region', { name: '计划' })).toBeNull();
  const process = screen.getByRole('region', { name: '处理过程' });
  expect(within(process).getByRole('button').getAttribute('aria-expanded')).toBe('false');
  fireEvent.click(within(process).getByRole('button', { name: /操作组/ }));
  expect(within(process).getByRole('region', { name: '计划' })).toBeTruthy();
  // A different task is never subdued merely because the session has a meeting.
  view.rerender(<SessionTimeline {...props} backgroundRunIds={['other-run']} />);
  expect(process.contains(screen.getByRole('region', { name: '计划' }))).toBe(true);
});

it('folds multiple contributed background runs without folding an ordinary reply', () => {
  const state = stateWith(
    ['first', 'second', 'ordinary'].flatMap((runId, index) => [
      item(`input:${runId}`, 'user_message', { inputId: runId, inputSeq: index + 1, text: runId }),
      item(`call:${runId}`, 'call', {
        runId,
        sourceInputSeq: index + 1,
        tool: 'files.read',
        status: 'running'
      }),
      item(`plan:${runId}`, 'plan', {
        runId,
        sourceInputSeq: index + 1,
        steps: [{ text: `${runId} 计划`, status: 'in_progress' }]
      })
    ])
  );
  const props = { state, draft: false, onSurfaceApplied: vi.fn() };
  const view = render(<SessionTimeline {...props} backgroundRunIds={['first', 'second']} />);
  expect(screen.getByText(/first 计划/).closest('[hidden]')).not.toBeNull();
  expect(screen.getByText(/second 计划/).closest('[hidden]')).not.toBeNull();
  expect(screen.getByText(/ordinary 计划/)).toBeTruthy();
  view.rerender(<SessionTimeline {...props} backgroundRunIds={['second']} />);
  expect(screen.getByText(/first 计划/)).toBeTruthy();
  expect(screen.getByText(/second 计划/).closest('[hidden]')).not.toBeNull();
  expect(screen.getByText(/ordinary 计划/)).toBeTruthy();
});

it('renders automatic meeting continuations as one collapsed shared process', () => {
  const state = stateWith([
    item('input:first', 'notice', {
      origin: 'meeting-organizer',
      inputSeq: 1,
      text: '会议整理已开启'
    }),
    item('call:first', 'call', {
      runId: 'r1',
      answeringInputSeq: 1,
      tool: 'meeting.transcript.read',
      timelineAt: '2026-10-27T02:01:00Z',
      status: 'succeeded'
    }),
    item('answer:first', 'agent_message', { runId: 'r1', text: '本轮整理已保存。' }),
    item('run:r1', 'notice', { runId: 'r1', status: 'succeeded', lastEventType: 'run.settled' }),
    item('input:next', 'notice', {
      origin: 'meeting-organizer',
      inputSeq: 2,
      text: '会议整理已开启'
    }),
    item('call:next', 'call', {
      runId: 'r2',
      answeringInputSeq: 2,
      tool: 'meeting.transcript.wait',
      status: 'running'
    })
  ]);
  const { container } = render(
    <SessionTimeline
      state={state}
      draft={false}
      onSurfaceApplied={vi.fn()}
      supplementalEntries={[
        { key: 'recording', at: '2026-10-27T02:00:00Z', node: <span>录音开始事件</span> }
      ]}
    />
  );
  expect(container.querySelectorAll('.sess-turn')).toHaveLength(1);
  for (const item of screen.queryAllByText('会议整理已开启'))
    expect(item.closest('[hidden]')).not.toBeNull();
  expect(screen.getByText('本轮整理已保存。').closest('[hidden]')).not.toBeNull();
  const process = screen.getByRole('region', { name: '处理过程' });
  const toggles = within(process).getAllByRole('button');
  expect(toggles).toHaveLength(2);
  const toggle = toggles[0]!;
  expect(
    screen.getByText('录音开始事件').compareDocumentPosition(process) &
      Node.DOCUMENT_POSITION_FOLLOWING
  ).toBeTruthy();
  expect(toggle.getAttribute('aria-expanded')).toBe('false');
  fireEvent.click(toggle);
  expect(screen.getByText('本轮整理已保存。')).toBeTruthy();
});

it('keeps the recording event without repeating informational service operation messages', () => {
  const state = stateWith([
    item('input:operation', 'notice', {
      origin: 'meeting-organizer',
      text: '会议整理已开启',
      timelineAt: '2026-10-26T02:00:00Z'
    })
  ]);
  render(
    <SessionTimeline
      state={state}
      draft={false}
      onSurfaceApplied={vi.fn()}
      supplementalEntries={[
        { key: 'recording', at: '2026-10-26T01:00:00Z', node: <span>录音开始事件</span> }
      ]}
    />
  );
  const recording = screen.getByText('录音开始事件');
  expect(recording).toBeTruthy();
  expect(screen.queryByText('会议整理已开启')).toBeNull();
  expect(document.querySelector('.sess-message-bubble')).toBeNull();
});

it('never suppresses a real user message or its pin because a meeting task is running', async () => {
  const props = {
    state: stateWith([
      item('input:background', 'user_message', {
        inputId: 'background',
        inputSeq: 1,
        text: '自动整理指令'
      }),
      item('reply', 'agent_message', { runId: 'r', sourceInputSeq: 1, text: '已处理' })
    ]),
    draft: false,
    onSurfaceApplied: vi.fn()
  };
  const view = render(<SessionTimeline {...props} backgroundRunIds={['r']} />);
  const root = screen.getByLabelText('会话时间线');
  vi.spyOn(root, 'getBoundingClientRect').mockReturnValue({
    top: 0,
    bottom: 600,
    height: 600
  } as DOMRect);
  vi.spyOn(
    document.querySelector('.sess-round-question')!,
    'getBoundingClientRect'
  ).mockReturnValue({ top: -100, bottom: -20, height: 80 } as DOMRect);
  fireEvent.scroll(root);
  await act(() => new Promise<void>((resolve) => window.requestAnimationFrame(() => resolve())));
  expect(screen.getByRole('button', { name: '回到这条消息：自动整理指令' })).toBeTruthy();
  expect(document.querySelector('.sess-message-bubble')?.textContent).toBe('自动整理指令');
  view.rerender(<SessionTimeline {...props} />);
  expect(screen.getByRole('button', { name: '回到这条消息：自动整理指令' })).toBeTruthy();
});

it('keeps authorization results in order through decision, execution, collapse and reload', () => {
  const approval = item('permission', 'call', {
    runId: 'r',
    callId: 'c',
    tool: 'office.create',
    status: 'intended',
    approval: { status: 'pending', requestDigest: 'd' },
    receipt: { parameters: { title: '全景', format: 'pptx' } }
  });
  const active = { session: { ...detail.session, mainRunId: 'r' }, liveRun: { id: 'r' } };
  const props = { draft: false, onSurfaceApplied: vi.fn() };
  const view = render(<SessionTimeline {...props} state={stateWith([approval], active)} />);
  expect(screen.queryByLabelText('授权结果')).toBeNull();
  const decided = {
    ...approval,
    payload: {
      ...(approval.payload as object),
      status: 'running',
      approval: {
        status: 'approved',
        requestDigest: 'd',
        decidedBy: 'human',
        decidedAt: '2026-12-02T06:00:00.000Z'
      }
    }
  };
  view.rerender(<SessionTimeline {...props} state={stateWith([decided], active)} />);
  const card = screen.getByLabelText('授权结果');
  expect(card.textContent).toContain('创建文档 · 全景.pptx');
  expect(card.textContent).toContain('已允许');
  expect(card.querySelector('time')?.dateTime).toBe('2026-12-02T06:00:00.000Z');
  const question = item('q', 'question', {
    askedByRun: 'r',
    status: 'answered',
    question: '什么方向？',
    answer: '技术'
  });
  const final = item('done', 'agent_message', {
    runId: 'r',
    text: '已完成文件',
    phase: 'final_answer'
  });
  const settled = stateWith([
    decided,
    question,
    final,
    item('settled', 'notice', { runId: 'r', status: 'succeeded', lastEventType: 'run.settled' })
  ]);
  view.rerender(<SessionTimeline {...props} state={settled} />);
  expect(screen.getByLabelText('授权结果')).toBe(card);
  for (const turn of document.querySelectorAll<HTMLButtonElement>(
    '[data-turn-process][aria-expanded="false"]'
  ))
    fireEvent.click(turn);
  fireEvent.click(screen.getByRole('button', { name: /^创建文档/ }));
  expect(screen.getByLabelText('授权结果')).toBe(card);
  expect(
    card.compareDocumentPosition(screen.getByLabelText('问题与回答')) &
      Node.DOCUMENT_POSITION_FOLLOWING
  ).toBeTruthy();
  view.unmount();
  for (const presentation of ['full', 'assistant'] as const) {
    const reloaded = render(
      <SessionTimeline
        {...props}
        presentation={presentation}
        state={JSON.parse(JSON.stringify(settled))}
      />
    );
    expect(screen.getAllByLabelText('授权结果')).toHaveLength(1);
    const result = screen.getByLabelText('授权结果');
    expect(
      result.compareDocumentPosition(screen.getByLabelText('问题与回答')) &
        Node.DOCUMENT_POSITION_FOLLOWING
    ).toBeTruthy();
    expect(
      screen.getByLabelText('问题与回答').compareDocumentPosition(screen.getByText('已完成文件')) &
        Node.DOCUMENT_POSITION_FOLLOWING
    ).toBeTruthy();
    expect(within(screen.getByLabelText('问题与回答')).queryByText('AskQuestion')).toBeNull();
    reloaded.unmount();
  }
});

it('retains a nested authorization result when the process is folded or compact', () => {
  const parent = item('parent', 'call', {
    tool: 'agent.delegate',
    runId: 'r',
    status: 'succeeded'
  });
  const child = {
    ...item('child', 'call', {
      tool: 'office.create',
      runId: 'r',
      callId: 'c',
      status: 'succeeded',
      approval: { status: 'approved', requestDigest: 'digest', decidedBy: 'human' },
      receipt: { parameters: { title: '嵌套文档', format: 'docx' } }
    }),
    parentItemId: 'parent'
  };
  const state = stateWith([
    parent,
    child,
    item('final', 'agent_message', { runId: 'r', text: '完成', phase: 'final_answer' })
  ]);
  for (const presentation of ['full', 'assistant'] as const) {
    const view = render(
      <SessionTimeline
        state={state}
        draft={false}
        presentation={presentation}
        onSurfaceApplied={vi.fn()}
      />
    );
    expect(screen.getAllByLabelText('授权结果')).toHaveLength(1);
    expect(screen.getByLabelText('授权结果').textContent).toContain('嵌套文档.docx');
    view.unmount();
  }
});

it.each([
  ['device.weather.read', '读取天气', 'failed', '执行失败'],
  ['device.location.read', '读取当前位置', 'cancelled', '已取消'],
  ['device.share.text', '系统分享', 'opened', '已交给系统处理']
])('shows the native %s receipt in the collapsed tool row', (tool, operation, status, label) => {
  const state = stateWith([
    item('phone', 'call', {
      runId: 'r',
      callId: 'tool:phone',
      tool,
      toolDisplay: { provider: '手机', operation },
      status: 'succeeded',
      detail: JSON.stringify({
        output: JSON.stringify({ isError: false, value: { status } })
      })
    })
  ]);
  const view = render(<SessionTimeline draft={false} state={state} onSurfaceApplied={vi.fn()} />);
  for (const toggle of view.container.querySelectorAll(
    '[data-turn-process][aria-expanded="false"]'
  ))
    fireEvent.click(toggle);
  const row = screen.getByRole('button', { name: new RegExp(operation) });
  expect(row.textContent).toContain(label);
  expect(row.getAttribute('aria-label')).not.toContain('已完成');
  fireEvent.click(row);
  expect(row.closest('.sess-tool-call')?.textContent).toContain(status);
});

it('shows a queued download in the collapsed tool row without claiming file completion', () => {
  const ref = '019f0000-0000-7000-8000-0000abcde012';
  const state = stateWith([
    item('download', 'call', {
      runId: 'r',
      callId: 'tool:download',
      tool: 'device.downloads.start',
      toolDisplay: { provider: '手机', operation: '从公开链接下载文件' },
      status: 'succeeded',
      detail: JSON.stringify({
        parameters: JSON.stringify({
          name: 'report.pdf',
          url: 'https://example.org/private-id/report'
        }),
        output: JSON.stringify({
          isError: false,
          value: { status: 'completed', data: { ref, state: 'queued' } }
        })
      })
    })
  ]);
  const view = render(<SessionTimeline draft={false} state={state} onSurfaceApplied={vi.fn()} />);
  for (const toggle of view.container.querySelectorAll(
    '[data-turn-process][aria-expanded="false"]'
  ))
    fireEvent.click(toggle);
  const row = screen.getByRole('button', { name: /从公开链接下载文件.*已排队/ });
  expect(row.textContent).toContain('已排队');
  expect(row.textContent).not.toMatch(/已完成|private-id/);
});

it('shows each native clock outcome once outside the folded process in both views', () => {
  vi.stubGlobal('__keecoNativeBridge', { request: vi.fn() });
  vi.stubGlobal('navigator', { userAgent: 'iPhone' });
  const alarm = { at: '2027-01-03T09:25:00+08:00', label: '起床' };
  const state = stateWith([
    item('parent', 'call', { tool: 'agent.delegate', runId: 'r', status: 'succeeded' }),
    {
      ...item('opened', 'call', {
        runId: 'r',
        callId: 'a',
        tool: 'device.alarm.set',
        status: 'succeeded',
        approval: { status: 'approved', decidedBy: 'policy:session-owned' },
        detail: JSON.stringify({
          parameters: JSON.stringify(alarm),
          output: JSON.stringify({ isError: false, value: { status: 'opened' } })
        })
      }),
      parentItemId: 'parent'
    },
    item('failed', 'call', {
      runId: 'r',
      callId: 'b',
      tool: 'device.alarm.set',
      status: 'succeeded',
      approval: { status: 'approved', decidedBy: 'human' },
      receipt: {
        parameters: { ...alarm, label: '晨会' },
        output: { status: 'failed', code: 'schedule_expired' }
      }
    }),
    item('cancelled', 'call', {
      runId: 'r',
      callId: 'c',
      tool: 'device.timer.start',
      status: 'succeeded',
      receipt: { parameters: { seconds: 600, label: '泡茶' }, output: { status: 'cancelled' } }
    }),
    item('final', 'agent_message', { runId: 'r', text: '请核对', phase: 'final_answer' })
  ]);
  for (const presentation of ['full', 'assistant'] as const) {
    const view = render(
      <SessionTimeline
        state={state}
        draft={false}
        presentation={presentation}
        onSurfaceApplied={vi.fn()}
      />
    );
    const [opened, cancelled] = screen.getAllByRole('article', { name: '执行结果' });
    expect(opened?.textContent).toContain('起床');
    expect(opened?.textContent).toContain('请到“时钟”核对');
    expect(opened?.querySelector('h3')?.textContent).toMatch(/\d+:\d{2}/);
    expect(cancelled?.textContent).toContain('泡茶');
    expect(cancelled?.textContent).toContain('已取消');
    const failed = screen.getByRole('article', { name: '授权结果' });
    expect(failed.textContent).toContain('操作失败');
    expect(failed.textContent).toContain('重新选择');
    for (const card of [opened, failed, cancelled]) {
      expect(card?.querySelector('button, [data-tone="success"]')).toBeNull();
    }
    for (const toggle of view.container.querySelectorAll(
      '[data-turn-process][aria-expanded="false"]'
    ))
      fireEvent.click(toggle);
    expect(screen.getAllByLabelText('授权结果')).toHaveLength(1);
    expect(screen.getAllByLabelText('执行结果')).toHaveLength(2);
    view.unmount();
  }
});

it('keeps an Android Clock handoff unverified even when a receiver returns an identifier', () => {
  const state = stateWith([
    item('handoff', 'call', {
      runId: 'r',
      callId: 'a',
      tool: 'device.clock.alarm',
      status: 'succeeded',
      receipt: {
        parameters: { hour: 7, minute: 5, label: '例会' },
        output: { status: 'completed', ref: 'private-reference' }
      }
    }),
    item('final', 'agent_message', { runId: 'r', text: '收到', phase: 'final_answer' })
  ]);
  render(<SessionTimeline draft={false} state={state} onSurfaceApplied={vi.fn()} />);
  const card = screen.getByLabelText('执行结果');
  expect(card.textContent).toContain('07:05');
  expect(card.textContent).toContain('核对是否保存');
  expect(card.textContent).not.toMatch(/已完成|private-reference/);
});

it('only marks a direct clock write complete when its reference is recorded and keeps it private', () => {
  const ref = '019f0000-0000-7000-8000-0000abcde012';
  const alarm = (output: object) =>
    stateWith([
      item('alarm', 'call', {
        runId: 'r',
        callId: 'a',
        tool: 'device.alarm.set',
        status: 'succeeded',
        receipt: { parameters: { at: '2027-01-03T09:25:00+08:00', label: '起床' }, output }
      }),
      item('final', 'agent_message', { runId: 'r', text: '收到', phase: 'final_answer' })
    ]);
  const props = { draft: false, onSurfaceApplied: vi.fn() };
  const view = render(<SessionTimeline {...props} state={alarm({ status: 'completed' })} />);
  expect(screen.getByLabelText('执行结果').textContent).toContain('结果待核对');
  view.rerender(<SessionTimeline {...props} state={alarm({ status: 'completed', ref })} />);
  const card = screen.getByLabelText('执行结果');
  expect(card.textContent).toContain('已完成');
  expect(card.textContent).not.toContain(ref);
});

it('keeps a human continuation visible when its existing run is contributed as background', () => {
  const state = stateWith([
    item('background', 'notice', { origin: 'meeting-organizer', inputSeq: 1, text: '自动整理' }),
    item('background-call', 'call', {
      runId: 'meeting-run',
      sourceInputSeq: 1,
      tool: 'meeting.transcript.wait',
      status: 'succeeded'
    }),
    item('human-followup', 'user_message', {
      inputId: 'human',
      inputSeq: 2,
      text: '根据会议资料继续回答'
    }),
    item('human-reply', 'agent_message', {
      runId: 'meeting-run',
      sourceInputSeq: 1,
      text: '会话继续正常，已读取会议资料。'
    })
  ]);
  const props = {
    state,
    draft: false,
    onSurfaceApplied: vi.fn(),
    backgroundRunIds: ['meeting-run']
  };
  const view = render(<SessionTimeline {...props} />);
  expect(screen.getByText('会话继续正常，已读取会议资料。').closest('[hidden]')).toBeNull();
  view.unmount();
  render(<SessionTimeline {...props} />);
  expect(screen.getByText('会话继续正常，已读取会议资料。').closest('[hidden]')).toBeNull();
});

it('keeps a retrying input visible and clears its notice when durable delivery completes', () => {
  const props = { draft: false, onSurfaceApplied: vi.fn() };
  const pending = item('input:retry', 'user_message', {
    text: '重启后继续',
    inputSeq: 1,
    retrying: true
  });
  const view = render(<SessionTimeline {...props} state={stateWith([pending])} />);
  expect(screen.getByText('重启后继续')).toBeTruthy();
  expect(screen.getByText('服务暂时不可用，消息已保留，正在等待重试。')).toBeTruthy();
  expect(screen.queryByText('该输入未被接纳')).toBeNull();
  view.rerender(
    <SessionTimeline
      {...props}
      state={stateWith([
        item('input:retry', 'user_message', { text: '重启后继续', inputSeq: 1, retrying: false })
      ])}
    />
  );
  expect(screen.queryByText('服务暂时不可用，消息已保留，正在等待重试。')).toBeNull();
  expect(screen.getAllByText('重启后继续')).toHaveLength(1);
});

it('keeps graph branches and the contributing member in the ordinary reply process', () => {
  const summary =
    '分支 content · A · 读取资料 · 已完成\n分支 review · B · 引用成员结论 · 已完成 · 版本复核员 · Run member-run';
  const process = {
    version: 1,
    kind: 'session.plan.execution',
    role: 'progress',
    status: 'succeeded',
    visibility: 'visible',
    title: '核对附件与成员结论',
    summary,
    runId: 'r1',
    groupId: 'graph-run',
    inputSeq: 1
  };
  const state = stateWith([
    item('u', 'user_message', { inputSeq: 1, text: '核对附件' }),
    item('graph', 'notice', {
      lastEventType: 'process.updated',
      runId: 'r1',
      answeringInputSeq: 1,
      process
    }),
    item('a', 'agent_message', { runId: 'r1', answeringInputSeq: 1, text: '批号已核对' }),
    item('r', 'notice', {
      lastEventType: 'run.settled',
      runId: 'r1',
      answeringInputSeq: 1,
      status: 'succeeded',
      resultItemId: 'a'
    })
  ]);
  render(<SessionTimeline state={state} draft={false} onSurfaceApplied={vi.fn()} />);
  const turn = screen.getByRole('article', { name: 'KeeCo 的回复' });
  expect(within(turn).getByText('批号已核对')).toBeTruthy();
  const history = within(turn).getByRole('region', { name: '处理过程' });
  for (const toggle of within(history).queryAllByRole('button', { expanded: false }))
    fireEvent.click(toggle);
  expect(within(history).getByText('核对附件与成员结论')).toBeTruthy();
  expect(within(history).getByText(/版本复核员 · Run member-run/)).toBeTruthy();
});

it('shows the continued answer once and keeps unrelated progress when expanded', () => {
  const state = stateWith([
    item('q1', 'user_message', { inputSeq: 1, text: '总结材料' }),
    item('progress', 'agent_message', { runId: 'r1', text: '已读材料' }),
    item('message:r1:first', 'agent_message', {
      runId: 'r1',
      callId: 'first',
      text: '截止日期为',
      interrupted: true
    }),
    item('message:r1:second', 'agent_message', {
      runId: 'r1',
      callId: 'second',
      text: '截止日期为六月三日。',
      continuedFromItemId: 'message:r1:first'
    }),
    item('done', 'notice', {
      lastEventType: 'run.settled',
      runId: 'r1',
      status: 'succeeded',
      resultItemId: 'message:r1:second'
    })
  ]);
  render(<SessionTimeline state={state} draft={false} onSurfaceApplied={vi.fn()} />);
  expect(screen.getByText('截止日期为六月三日。').closest('[hidden]')).toBeNull();
  const history = screen.getByRole('region', { name: '处理过程' });
  for (const toggle of within(history).queryAllByRole('button', { expanded: false }))
    fireEvent.click(toggle);
  expect(within(history).getByText('已读材料').closest('[hidden]')).toBeNull();
  expect(screen.queryByText('截止日期为')).toBeNull();
  expect(screen.queryByText('回复中断，以上为部分内容。')).toBeNull();
});

it('updates live text without reassembling settled rounds and refreshes restore controls', async () => {
  const settledItems = [
    item('q1', 'user_message', { inputSeq: 1, text: '第一轮问题' }),
    item('call:1', 'call', { runId: 'r1', tool: 'web.search', status: 'succeeded' }),
    item('a1', 'agent_message', {
      runId: 'r1',
      answeringInputSeq: 1,
      status: 'succeeded',
      text: '第一轮已结束答案'
    }),
    item('r1-done', 'notice', {
      lastEventType: 'run.settled',
      runId: 'r1',
      answeringInputSeq: 1,
      status: 'succeeded',
      resultItemId: 'a1'
    }),
    item('q2', 'user_message', { inputSeq: 2, text: '第二轮问题' })
  ];
  const baseState = stateWith(settledItems);
  const renderInteraction = vi.fn((_itemId: string) => null);
  const customPresent = vi.fn(() => ({ title: '自定义' }));
  const view = render(
    <SessionTimeline
      state={baseState}
      draft={false}
      connectionRequests={[]}
      backgroundRunIds={['bg-run']}
      processDefinitions={[{ kind: 'custom', present: customPresent }]}
      onSurfaceApplied={() => {}}
      onRestore={() => {}}
      onBranch={() => {}}
      renderInteraction={renderInteraction}
    />
  );
  const round1Node = document.querySelector('[data-timeline-anchor="q1"]');
  expect(round1Node).toBeTruthy();
  const call1Renders = () =>
    renderInteraction.mock.calls.filter(([itemId]) => itemId === 'call:1').length;
  const initialCalls = call1Renders();
  expect(initialCalls).toBe(1);

  const assemble = vi.spyOn(ConversationAssembler.prototype, 'replace');
  let streaming = baseState;
  for (let i = 0; i < 4; i++) {
    streaming = sessionViewReducer(streaming, {
      type: 'envelope',
      envelope: {
        kind: 'preview',
        frame: {
          sessionId: 's1',
          runId: 'r2',
          itemId: 'm2',
          attemptId: 'att-1',
          streamEpoch: 'ep-1',
          chunkIndex: i,
          contentKind: 'text',
          delta: `流式片段${i} `
        }
      }
    });
    view.rerender(
      <SessionTimeline
        state={streaming}
        draft={false}
        connectionRequests={[]}
        backgroundRunIds={['bg-run']}
        processDefinitions={[{ kind: 'custom', present: customPresent }]}
        onSurfaceApplied={() => {}}
        onRestore={() => {}}
        onBranch={() => {}}
        renderInteraction={renderInteraction}
      />
    );
  }
  expect(assemble).toHaveBeenCalledTimes(1);
  expect(await screen.findByText('流式片段0 流式片段1 流式片段2 流式片段3')).toBeTruthy();
  expect(document.querySelector('[data-timeline-anchor="q1"]')).toBe(round1Node);
  expect(call1Renders()).toBe(initialCalls);

  // Presence change on action callback (defined -> undefined) must re-render settled controls.
  view.rerender(
    <SessionTimeline
      state={streaming}
      draft={false}
      backgroundRunIds={['bg-run']}
      processDefinitions={[{ kind: 'custom', present: customPresent }]}
      onSurfaceApplied={() => {}}
      onBranch={() => {}}
      renderInteraction={renderInteraction}
    />
  );
  expect(call1Renders()).toBe(initialCalls + 1);

  // Explicit restoring change must re-render settled round controls immediately.
  view.rerender(
    <SessionTimeline
      state={streaming}
      draft={false}
      restoring={1}
      backgroundRunIds={['bg-run']}
      processDefinitions={[{ kind: 'custom', present: customPresent }]}
      onSurfaceApplied={() => {}}
      onRestore={() => {}}
      onBranch={() => {}}
      renderInteraction={renderInteraction}
    />
  );
  expect(call1Renders()).toBe(initialCalls + 2);
  expect(screen.getByRole('button', { name: '正在回到检查点' })).toHaveProperty('disabled', true);
});

it('updates navigation excerpt when a settled round continues into a new run preview', () => {
  const roundsFixture = [
    item('q1', 'user_message', { inputSeq: 1, text: '第一轮' }),
    item('q2', 'user_message', { inputSeq: 2, text: '第二轮' }),
    item('q3', 'user_message', { inputSeq: 3, text: '第三轮' }),
    item('q4', 'user_message', { inputSeq: 4, text: '第四轮' }),
    item('q5', 'user_message', { inputSeq: 5, text: '第五轮' }),
    item('q6', 'user_message', { inputSeq: 6, text: '第六轮问题' }),
    item('ask6', 'question', {
      runId: 'r1',
      answeringInputSeq: 6,
      blocking: 'run',
      status: 'answered',
      answered: true,
      questionId: 'quest-6',
      question: '继续吗'
    }),
    item('a6', 'agent_message', {
      runId: 'r1',
      answeringInputSeq: 6,
      status: 'succeeded',
      text: '第六轮已结束答案'
    }),
    item('r1-done', 'notice', {
      lastEventType: 'run.settled',
      runId: 'r1',
      answeringInputSeq: 6,
      status: 'succeeded',
      resultItemId: 'a6'
    })
  ];
  const initial = stateWith(roundsFixture);
  const view = render(<SessionTimeline state={initial} draft={false} onSurfaceApplied={vi.fn()} />);
  const nav = screen.getByRole('navigation', { name: '对话导航' });
  const targetButton = () => within(nav).getByRole('button', { name: '第 6 轮：第六轮问题' });
  fireEvent.mouseEnter(targetButton());
  expect(within(nav).getByText('第六轮已结束答案')).toBeTruthy();

  // Continuation starts r2 inside q6's visible turn with a non-answer reasoning preview before r2 emits its final text.
  const continued = sessionViewReducer(
    stateWith(roundsFixture, {
      liveRun: { runId: 'r2', status: 'running' },
      inputs: [
        {
          id: 'in-cont',
          inputSeq: 7,
          kind: 'advance',
          status: 'claimed',
          targetRunId: null,
          blockedReason: null,
          createdAt: '2026-09-29T00:01:00Z',
          questionContinuation: {
            questionId: 'quest-6',
            runId: 'r1',
            responseMode: 'continue'
          },
          claim: { claimedByRun: 'r2' }
        }
      ]
    }),
    {
      type: 'envelope',
      envelope: {
        kind: 'preview',
        frame: {
          sessionId: 's1',
          runId: 'r2',
          itemId: 'm-r2',
          attemptId: 'att-r2',
          streamEpoch: 'ep-r2',
          chunkIndex: 0,
          contentKind: 'reasoning_summary',
          delta: '继续检索中'
        }
      }
    }
  );
  view.rerender(<SessionTimeline state={continued} draft={false} onSurfaceApplied={vi.fn()} />);
  fireEvent.mouseEnter(targetButton());
  expect(within(nav).queryByText('第六轮已结束答案')).toBeNull();

  // A policy revision must not retain excerpts from a previous view.
  const policyUpdated = {
    ...continued,
    policyRevision: continued.policyRevision + 1
  };
  view.rerender(<SessionTimeline state={policyUpdated} draft={false} onSurfaceApplied={vi.fn()} />);
  fireEvent.mouseEnter(targetButton());
  expect(within(nav).queryByText('第六轮已结束答案')).toBeNull();
});

it('coalesces pinnedQuestion scroll updates into requestAnimationFrame and cancels pending frames on unmount', () => {
  let nextFrameId = 0;
  const scheduled = new Map<number, FrameRequestCallback>();
  const rAF = vi.spyOn(window, 'requestAnimationFrame').mockImplementation((cb) => {
    const id = ++nextFrameId;
    scheduled.set(id, cb);
    return id;
  });
  const cAF = vi.spyOn(window, 'cancelAnimationFrame').mockImplementation((id) => {
    scheduled.delete(id);
  });
  const state = stateWith([
    item('q1', 'user_message', { inputSeq: 1, text: '首轮问题' }),
    item('a1', 'agent_message', { runId: 'r1', answeringInputSeq: 1, text: '首轮回答' })
  ]);
  const view = render(<SessionTimeline state={state} draft={false} onSurfaceApplied={vi.fn()} />);
  const scroller = screen.getByLabelText('会话时间线');
  const question = document.querySelector('.sess-round-question')!;
  const scrollerRect = vi
    .spyOn(scroller, 'getBoundingClientRect')
    .mockReturnValue({ top: 0, bottom: 500 } as DOMRect);
  const questionRect = vi
    .spyOn(question, 'getBoundingClientRect')
    .mockReturnValue({ top: -60, bottom: -10, height: 50 } as DOMRect);
  scrollerRect.mockClear();
  questionRect.mockClear();

  fireEvent.scroll(scroller);
  fireEvent.scroll(scroller);
  fireEvent.scroll(scroller);
  expect(rAF).toHaveBeenCalledTimes(1);
  expect(screen.queryByRole('button', { name: '回到这条消息：首轮问题' })).toBeNull();

  act(() => {
    const callbacks = [...scheduled.values()];
    scheduled.clear();
    callbacks.forEach((cb) => cb(16));
  });
  expect(screen.getByRole('button', { name: '回到这条消息：首轮问题' })).toBeTruthy();

  fireEvent.scroll(scroller);
  expect(scheduled.size).toBe(1);
  view.unmount();
  expect(cAF).toHaveBeenCalled();
  expect(scheduled.size).toBe(0);
});

it('rerenders a settled round without duplicating MemberJoinCard when a member arrival moves to a later turn', () => {
  const collaboration = {
    members: [
      {
        name: '协作者',
        item: item('delegation:move', 'call', {
          createdAt: '2026-11-20T10:00:02Z',
          answeringInputSeq: 1,
          participation: { kind: 'delegated', runId: 'run-early', depth: 1 }
        }),
        parentRunId: 'run-early',
        task: '核对附件',
        state: 'settled'
      }
    ],
    onOpen: vi.fn()
  };
  const initial = stateWith([
    item('u1', 'user_message', {
      inputSeq: 1,
      text: '先查第一轮',
      timelineAt: '2026-11-20T10:00:00Z'
    }),
    item('u2', 'user_message', {
      inputSeq: 2,
      text: '再追问第二轮',
      timelineAt: '2026-11-20T10:01:00Z'
    })
  ]);
  const view = render(
    <SessionTimeline
      state={initial}
      draft={false}
      collaboration={collaboration}
      onSurfaceApplied={vi.fn()}
    />
  );
  expect(screen.getAllByRole('button', { name: '查看协作者的会话' })).toHaveLength(1);

  const moved = sessionViewReducer(
    { ...initial, liveRun: { runId: 'run-early', status: 'running' } },
    {
      type: 'envelope',
      envelope: {
        kind: 'preview',
        frame: {
          sessionId: 's1',
          runId: 'run-early',
          itemId: 'm-early',
          attemptId: 'att-early',
          streamEpoch: 'ep-early',
          chunkIndex: 0,
          contentKind: 'text',
          delta: '延迟回合出现'
        }
      }
    }
  );
  view.rerender(
    <SessionTimeline
      state={moved}
      draft={false}
      collaboration={collaboration}
      onSurfaceApplied={vi.fn()}
    />
  );
  expect(screen.getAllByRole('button', { name: '查看协作者的会话' })).toHaveLength(1);
});

it('rerenders a settled historical round when itemsLoaded delivers a newer item revision', () => {
  const onSurfaceApplied = vi.fn();
  const settledInitial = stateWith([
    item('u-hist', 'user_message', {
      inputSeq: 1,
      text: '历史问题',
      timelineAt: '2026-11-20T10:00:00Z'
    }),
    item('a-hist', 'agent_message', {
      inputSeq: 1,
      runId: 'run-hist',
      text: '旧版本答复',
      timelineAt: '2026-11-20T10:00:01Z'
    }),
    item('u-next', 'user_message', {
      inputSeq: 2,
      text: '最新一轮',
      timelineAt: '2026-11-20T10:01:00Z'
    })
  ]);
  const view = render(
    <SessionTimeline state={settledInitial} draft={false} onSurfaceApplied={onSurfaceApplied} />
  );
  expect(screen.getByText('旧版本答复')).toBeTruthy();

  const durableEdited = sessionViewReducer(settledInitial, {
    type: 'itemsLoaded',
    items: [
      {
        ...item('a-hist', 'agent_message', {
          inputSeq: 1,
          runId: 'run-hist',
          text: '修订后的答复',
          timelineAt: '2026-11-20T10:00:01Z'
        }),
        revision: 2
      }
    ]
  });
  view.rerender(
    <SessionTimeline state={durableEdited} draft={false} onSurfaceApplied={onSurfaceApplied} />
  );
  expect(screen.getByText('修订后的答复')).toBeTruthy();
  expect(screen.queryByText('旧版本答复')).toBeNull();
});

it('links the original request without carrying forward an artifact snapshot target', () => {
  const source = {
    ...item('input:req', 'user_message', { inputSeq: 1, text: '核对摘要' }),
    requestedExecution: { runId: 'run-a', actorId: 'editor-id' }
  };
  const answer = {
    ...item('message:run-a:ans', 'agent_message', {
      runId: 'run-a',
      answeringInputSeq: 1,
      status: 'succeeded',
      text: '已完成。',
      lastEventType: 'agent.message.committed'
    }),
    contribution: { runId: 'run-a', agentId: 'writer', revisionId: 'r1', name: '助手' }
  };
  const settledTail = item('input:next', 'user_message', { inputSeq: 2, text: '下一轮' });
  const state = stateWith([source, answer, settledTail]);
  const onSurfaceApplied = vi.fn();
  function NavHarness() {
    const location = useLocation();
    const navigate = useNavigate();
    return (
      <>
        <span data-testid="loc">{location.search}</span>
        <button type="button" onClick={() => navigate('/session/s1?keep=yes')}>
          切换路由参数
        </button>
        <SessionTimeline state={state} draft={false} onSurfaceApplied={onSurfaceApplied} />
      </>
    );
  }
  render(
    <MemoryRouter
      initialEntries={[
        '/session/s1?comparison=1&keep=yes&highlightResource=artifact-1&highlightVersion=version-1'
      ]}
    >
      <Routes>
        <Route path="/session/s1" element={<NavHarness />} />
      </Routes>
    </MemoryRouter>
  );
  const href1 = screen.getByRole('link', { name: '查看原始请求' }).getAttribute('href') ?? '';
  expect(href1).toContain('comparison=1');
  expect(href1).toContain('highlightItem=input%3Areq');
  expect(new URLSearchParams(href1).has('highlightResource')).toBe(false);
  expect(new URLSearchParams(href1).has('highlightVersion')).toBe(false);

  fireEvent.click(screen.getByRole('button', { name: '切换路由参数' }));
  const href2 = screen.getByRole('link', { name: '查看原始请求' }).getAttribute('href') ?? '';
  expect(href2).toContain('keep=yes');
  expect(href2).not.toContain('comparison=1');
  expect(href2).toContain('highlightItem=input%3Areq');
});

it('skips re-rendering settled historical rounds when items arrive in a later round, while updating a settled round when its own dependency arrives', () => {
  const histCallRenderCount = vi.fn();
  const tailCallRenderCount = vi.fn();
  const histChildRenderCount = vi.fn();
  const renderExtension = (itemId: string) => {
    if (itemId === 'call:hist') histCallRenderCount();
    if (itemId === 'call:tail') tailCallRenderCount();
    if (itemId === 'call:hist-child') histChildRenderCount();
    return null;
  };
  const initial = stateWith([
    item('input:r1', 'user_message', { inputSeq: 1, text: '第一轮问题' }),
    item('call:hist', 'call', {
      runId: 'run-r1',
      tool: 'file.read',
      status: 'succeeded',
      input: { path: 'a.txt' }
    }),
    item('msg:r1', 'agent_message', {
      runId: 'run-r1',
      answeringInputSeq: 1,
      status: 'succeeded',
      text: '第一轮完成'
    }),
    item('run:run-r1', 'notice', {
      runId: 'run-r1',
      status: 'succeeded',
      lastEventType: 'run.settled'
    }),
    item('input:r2', 'user_message', { inputSeq: 2, text: '第二轮问题' }),
    item('call:tail', 'call', {
      runId: 'run-r2',
      tool: 'file.read',
      status: 'running',
      input: { path: 'b.txt' }
    })
  ]);
  const view = render(
    <SessionTimeline
      state={initial}
      draft={false}
      onSurfaceApplied={vi.fn()}
      renderInteraction={renderExtension}
    />
  );
  expect(histCallRenderCount).toHaveBeenCalledTimes(1);
  expect(tailCallRenderCount).toHaveBeenCalledTimes(1);

  // Appending a new answer item and an unrelated Office call receipt in round 2 must NOT re-render settled round 1.
  const round2Progressed = sessionViewReducer(initial, {
    type: 'itemsLoaded',
    items: projectSessionFixture([
      item('call:r2-office', 'call', {
        runId: 'run-r2',
        tool: 'office.create',
        status: 'succeeded',
        receipt: {
          output: { documentId: 'doc-unrelated', name: '无关文档.docx' }
        }
      }),
      item('msg:r2', 'agent_message', {
        runId: 'run-r2',
        answeringInputSeq: 2,
        status: 'succeeded',
        text: '第二轮完成'
      })
    ])
  });
  view.rerender(
    <SessionTimeline
      state={round2Progressed}
      draft={false}
      onSurfaceApplied={vi.fn()}
      renderInteraction={renderExtension}
    />
  );
  expect(histCallRenderCount).toHaveBeenCalledTimes(1);
  expect(tailCallRenderCount).toHaveBeenCalledTimes(2);

  // Attaching a direct child call from a DIFFERENT runId to settled call:hist MUST re-render settled round 1 and surface the child.
  const childForSettled = {
    ...item('call:hist-child', 'call', {
      runId: 'run-r1-child',
      tool: 'files.read',
      status: 'succeeded',
      receipt: { parameters: { path: 'child.txt' } }
    }),
    parentItemId: 'call:hist'
  };
  const round1ChildArrived = sessionViewReducer(round2Progressed, {
    type: 'itemsLoaded',
    items: projectSessionFixture([childForSettled])
  });
  view.rerender(
    <SessionTimeline
      state={round1ChildArrived}
      draft={false}
      onSurfaceApplied={vi.fn()}
      renderInteraction={renderExtension}
    />
  );
  expect(histCallRenderCount).toHaveBeenCalledTimes(2);
  expect(histChildRenderCount).toHaveBeenCalledTimes(1);
  expect(screen.getByText('child.txt')).toBeTruthy();
});

it('updates settled rounds when matching Office names, automation catalogs, or plugin records arrive later and ignores empty Office names', () => {
  const initial = stateWith([
    item('input:r1', 'user_message', { inputSeq: 1, text: '第一轮请求' }),
    item('call:r1-office', 'call', {
      runId: 'run-r1',
      tool: 'office.edit',
      status: 'succeeded',
      receipt: {
        provider: 'office',
        operation: 'edit',
        parameters: { documentId: 'doc-shared' }
      }
    }),
    item('call:r1-auto', 'call', {
      runId: 'run-r1',
      callId: 'call-r1-auto',
      tool: 'automation.update',
      status: 'succeeded',
      receipt: {
        parameters: {
          taskId: 'task-shared',
          expectedDefinitionDigest: 'dig-1',
          changes: { name: '新名字', agentId: 'agent-shared' }
        }
      },
      approval: {
        status: 'approved',
        decidedBy: 'user-1',
        requestDigest: 'req-auto-1'
      }
    }),
    item('call:r1-plug', 'call', {
      runId: 'run-r1',
      tool: 'custom.search',
      status: 'succeeded',
      toolDisplay: { provider: 'pkg-know', name: '检索条目' }
    }),
    item('msg:r1', 'agent_message', {
      runId: 'run-r1',
      answeringInputSeq: 1,
      status: 'succeeded',
      text: '第一轮完成'
    }),
    item('run:run-r1', 'notice', {
      runId: 'run-r1',
      status: 'succeeded',
      lastEventType: 'run.settled'
    }),
    item('input:r2', 'user_message', { inputSeq: 2, text: '第二轮请求' })
  ]);

  const view = render(<SessionTimeline state={initial} draft={false} onSurfaceApplied={vi.fn()} />);
  const round1Initial = view.container.querySelectorAll('.sess-round')[0] as HTMLElement;
  const expandInitial = round1Initial.querySelector('button[aria-expanded]');
  if (expandInitial?.getAttribute('aria-expanded') === 'false') fireEvent.click(expandInitial);
  expect(within(round1Initial).queryByText(/预算报告\.docx/)).toBeNull();
  expect(within(round1Initial).queryByText(/每日晨报/)).toBeNull();
  expect(
    round1Initial.querySelector('[data-process-item-id="call:r1-plug"] .plugin-identity-icon')
  ).toBeNull();

  // Round 2 introduces a matching Office doc receipt, automation.get receipt, and plugin.applied record.
  const enriched = sessionViewReducer(initial, {
    type: 'itemsLoaded',
    items: projectSessionFixture([
      item('call:r2-office-named', 'call', {
        runId: 'run-r2',
        tool: 'office.read',
        status: 'succeeded',
        receipt: {
          provider: 'office',
          operation: 'read',
          output: { documentId: 'doc-shared', name: '预算报告.docx' }
        }
      }),
      item('call:r2-auto-get', 'call', {
        runId: 'run-r2',
        tool: 'automation.get',
        status: 'succeeded',
        receipt: {
          output: {
            task: { id: 'task-shared', definitionDigest: 'dig-1', name: '每日晨报' }
          }
        }
      }),
      item('call:r2-plugin-load', 'call', {
        runId: 'run-r2',
        lastEventType: 'plugin.applied',
        pluginLifecycle: {
          revision: 1,
          state: 'mounted',
          at: '2026-11-27T01:00:00.000Z',
          pluginId: 'plug-know',
          installationId: 'inst-know',
          controlVersion: 1,
          packageVersion: '1.2.0',
          product: {
            sourceNamespace: 'marketplace',
            packageKey: 'pkg-know',
            name: '知识订阅',
            publisher: 'KeeCo',
            icon: 'https://example.com/know.png'
          },
          dependencies: [],
          effects: { provided: ['search'], capabilities: 1 }
        }
      })
    ])
  });
  view.rerender(<SessionTimeline state={enriched} draft={false} onSurfaceApplied={vi.fn()} />);
  const round1Enriched = view.container.querySelectorAll('.sess-round')[0] as HTMLElement;
  const expandEnriched = round1Enriched.querySelector('button[aria-expanded]');
  if (expandEnriched?.getAttribute('aria-expanded') === 'false') fireEvent.click(expandEnriched);
  const group = within(round1Enriched).getByRole('button', { name: /^操作组/ });
  if (group.getAttribute('aria-expanded') === 'false') fireEvent.click(group);
  expect(within(round1Enriched).getAllByText(/预算报告\.docx/).length).toBeGreaterThan(0);
  expect(within(round1Enriched).getAllByText(/每日晨报/).length).toBeGreaterThan(0);
  expect(
    round1Enriched
      .querySelector('[data-process-item-id="call:r1-plug"] .plugin-identity-icon img')
      ?.getAttribute('src')
  ).toBe('https://example.com/know.png');

  // A later succeeded Office receipt with an empty name must NOT shadow the earlier confirmed name.
  const emptyNameLater = sessionViewReducer(enriched, {
    type: 'itemsLoaded',
    items: projectSessionFixture([
      item('call:r2-office-empty', 'call', {
        runId: 'run-r2',
        tool: 'office.read',
        status: 'succeeded',
        receipt: {
          provider: 'office',
          operation: 'read',
          output: { documentId: 'doc-shared', name: '' }
        }
      })
    ])
  });
  view.rerender(
    <SessionTimeline state={emptyNameLater} draft={false} onSurfaceApplied={vi.fn()} />
  );
  const round1AfterEmpty = view.container.querySelectorAll('.sess-round')[0] as HTMLElement;
  expect(within(round1AfterEmpty).getAllByText(/预算报告\.docx/).length).toBeGreaterThan(0);
});

it('keeps settled rounds memoized across shared steer runs, memberArrival objects, and pending tail approvals', () => {
  const histApprovalRenderCount = vi.fn();
  const renderApproval = (approvals: readonly ApprovalRequest[]) => {
    const first = approvals[0]!;
    if (first.itemId === 'call:hist') histApprovalRenderCount();
    return <div data-approval-item={first.itemId}>{first.action}</div>;
  };

  const requestItem = {
    ...item('input:r1', 'user_message', {
      inputSeq: 1,
      text: '第一轮',
      timelineAt: '2026-11-27T01:00:00.000Z'
    }),
    requestedExecution: { runId: 'run-r1', actorId: 'writer' }
  };
  const initial = stateWith([
    requestItem,
    item('call:hist', 'call', {
      runId: 'run-r1',
      tool: 'file.read',
      status: 'running',
      timelineAt: '2026-11-27T01:00:00.000Z',
      input: { path: 'a.txt' },
      approval: { status: 'pending', requestDigest: 'dig-hist' }
    }),
    item('msg:r1', 'agent_message', {
      runId: 'run-r1',
      answeringInputSeq: 1,
      status: 'succeeded',
      timelineAt: '2026-11-27T01:00:01.000Z',
      text: '第一轮回答'
    }),
    item('run:run-r1', 'notice', {
      runId: 'run-r1',
      status: 'succeeded',
      lastEventType: 'run.settled',
      timelineAt: '2026-11-27T01:00:02.000Z'
    }),
    item('input:r2', 'user_message', {
      inputSeq: 2,
      text: '第二轮追问',
      timelineAt: '2026-11-27T02:00:00.000Z'
    }),
    item('call:tail', 'call', {
      runId: 'run-r2',
      tool: 'shell.exec',
      status: 'running',
      timelineAt: '2026-11-27T02:00:01.000Z',
      approval: { status: 'pending', requestDigest: 'dig-tail' }
    })
  ]);

  const members1 = [
    {
      participantKey: 'm1',
      name: '协作者',
      source: 'enterprise' as const,
      task: '请协作检查',
      state: 'joined' as const,
      item: requestItem,
      runId: 'run-m1',
      parentRunId: 'run-r1',
      startedAt: '2026-11-27T01:00:00.000Z'
    }
  ];
  const histApproval: ApprovalRequest = {
    itemId: 'call:hist',
    runId: 'run-r1',
    callId: 'c-hist',
    requestDigest: 'dig-hist',
    action: '读取历史文件',
    category: 'read',
    reason: '需要确认',
    changes: ['a.txt'],
    more: 0
  };
  const tailApproval: ApprovalRequest = {
    itemId: 'call:tail',
    runId: 'run-r2',
    callId: 'c-tail',
    requestDigest: 'dig-tail',
    action: '运行命令',
    category: 'shell',
    reason: '需要确认',
    changes: ['echo hi'],
    more: 0
  };
  const approvalsMap1 = new Map<string, readonly ApprovalRequest[]>([
    ['call:hist', [histApproval]],
    ['call:tail', [tailApproval]]
  ]);

  const view = render(
    <SessionTimeline
      state={initial}
      draft={false}
      collaboration={{ members: members1, onOpen: vi.fn() }}
      approvalsByItemId={approvalsMap1}
      renderApprovalInteraction={renderApproval}
      onSurfaceApplied={vi.fn()}
    />
  );
  expect(histApprovalRenderCount).toHaveBeenCalledTimes(1);
  expect(screen.getByText('运行命令')).toBeTruthy();

  // Rerender with rebuilt memberArrival, structurally identical hist approval, updated tail approval,
  // a shared steer call, and a trajectory-only model call (no modelName/usage).
  const steeredTrajectory = sessionViewReducer(initial, {
    type: 'itemsLoaded',
    items: projectSessionFixture([
      item('call:steer-unrelated', 'call', {
        runId: 'run-r1',
        tool: 'file.read',
        status: 'succeeded',
        timelineAt: '2026-11-27T02:00:02.000Z',
        input: { path: 'steer.txt' }
      }),
      item('call:steer-trajectory', 'call', {
        runId: 'run-r1',
        tool: 'model.generate',
        kind: 'model',
        status: 'succeeded',
        timelineAt: '2026-11-27T02:00:02.500Z'
      }),
      item('call:tail-2', 'call', {
        runId: 'run-r2',
        tool: 'file.read',
        status: 'succeeded',
        timelineAt: '2026-11-27T02:00:03.000Z',
        input: { path: 'tail.txt' }
      })
    ])
  });
  view.rerender(
    <SessionTimeline
      state={steeredTrajectory}
      draft={false}
      collaboration={{ members: [{ ...members1[0]! }], onOpen: vi.fn() }}
      approvalsByItemId={
        new Map([
          ['call:hist', [{ ...histApproval }]],
          ['call:tail', [{ ...tailApproval, action: '确认新命令' }]]
        ])
      }
      renderApprovalInteraction={renderApproval}
      onSurfaceApplied={vi.fn()}
    />
  );
  expect(histApprovalRenderCount).toHaveBeenCalledTimes(1);
  expect(screen.getByText('确认新命令')).toBeTruthy();

  // Removing the tail approval drops its production approval card without invalidating Round 1.
  view.rerender(
    <SessionTimeline
      state={steeredTrajectory}
      draft={false}
      collaboration={{ members: [{ ...members1[0]! }], onOpen: vi.fn() }}
      approvalsByItemId={new Map([['call:hist', [{ ...histApproval }]]])}
      renderApprovalInteraction={renderApproval}
      onSurfaceApplied={vi.fn()}
    />
  );
  expect(histApprovalRenderCount).toHaveBeenCalledTimes(1);
  expect(screen.queryByText('确认新命令')).toBeNull();

  // Attribute the shared run to the later turn, keeping the earlier approval memoized.
  const steeredWithUsage = sessionViewReducer(steeredTrajectory, {
    type: 'itemsLoaded',
    items: projectSessionFixture([
      item('call:steer-usage', 'call', {
        runId: 'run-r1',
        tool: 'model.generate',
        kind: 'model',
        status: 'succeeded',
        modelName: 'gpt-5',
        timelineAt: '2026-11-27T02:00:04.000Z',
        receipt: { kind: 'model', usage: { promptTokens: 120, completionTokens: 45 } }
      })
    ])
  });
  view.rerender(
    <SessionTimeline
      state={steeredWithUsage}
      draft={false}
      collaboration={{ members: [{ ...members1[0]! }], onOpen: vi.fn() }}
      approvalsByItemId={new Map([['call:hist', [{ ...histApproval }]]])}
      renderApprovalInteraction={renderApproval}
      onSurfaceApplied={vi.fn()}
    />
  );
  const [earlier, later] = view.container.querySelectorAll<HTMLElement>('.sess-round');
  expect(histApprovalRenderCount).toHaveBeenCalledTimes(1);
  expect(within(earlier!).queryByText('↑ 120')).toBeNull();
  expect(within(later!).getByText('gpt-5')).toBeTruthy();
  expect(within(later!).getByText('↑ 120')).toBeTruthy();
  expect(within(later!).getByText('↓ 45')).toBeTruthy();
});

it('rerenders a settled multi-run round when a backfill event closes an earlier run in process.runStates', () => {
  const input1 = item('input:r1', 'user_message', {
    inputSeq: 1,
    text: '第一轮任务',
    timelineAt: '2026-11-27T01:00:00.000Z'
  });
  const call2a = item('call:r2-a', 'call', {
    runId: 'run-2',
    inputSeq: 1,
    tool: 'file.read',
    status: 'succeeded',
    timelineAt: '2026-11-27T01:00:01.000Z',
    input: { path: 'three.txt' }
  });
  const call1a = item('call:r1-a', 'call', {
    runId: 'run-1',
    inputSeq: 1,
    tool: 'file.read',
    status: 'succeeded',
    timelineAt: '2026-11-27T01:00:02.000Z',
    input: { path: 'one.txt' }
  });
  const call1b = item('call:r1-b', 'call', {
    runId: 'run-1',
    inputSeq: 1,
    tool: 'file.read',
    status: 'running',
    timelineAt: '2026-11-27T01:00:03.000Z',
    input: { path: 'two.txt' }
  });
  const run1Ctrl = item('ctrl:run-1', 'notice', {
    runId: 'run-1',
    inputSeq: 1,
    status: 'succeeded',
    lastEventType: 'run.settled',
    endedAt: '2026-11-27T01:00:04.000Z',
    timelineAt: '2026-11-27T01:00:04.000Z'
  });
  const run2Ctrl: SessionItemView = {
    ...item('run:run-2', 'notice', {
      runId: 'run-2',
      inputSeq: 1,
      status: 'unknown',
      lastEventType: 'run.settled',
      timelineAt: '2026-11-27T01:00:05.000Z'
    }),
    process: {
      version: 1,
      kind: 'run',
      role: 'control',
      status: 'unknown',
      title: '运行状态',
      runId: 'run-2',
      inputSeq: 1
    }
  };
  const input2 = item('input:r2', 'user_message', {
    inputSeq: 2,
    text: '第二轮',
    timelineAt: '2026-11-27T02:00:00.000Z'
  });

  const allItems = projectSessionFixture([
    input1,
    call2a,
    call1a,
    call1b,
    run1Ctrl,
    run2Ctrl,
    input2
  ]).map((entry) =>
    entry.itemId === 'run:run-2' ? { ...entry, process: run2Ctrl.process } : entry
  );
  const eventFor = (
    seq: number,
    src: SessionItemView,
    type: string
  ): NonNullable<typeof initial.conversationEvents>[number] => ({
    eventId: `evt-${seq}`,
    seq: String(seq),
    type,
    itemId: src.itemId,
    occurredAt: '2026-11-27T01:00:00.000Z',
    process: (() => {
      const {
        title: _t,
        summary: _s,
        nextStep: _n,
        ...rest
      } = (src.process ?? projectSessionProcess(src)!) as NonNullable<SessionItemView['process']>;
      return rest;
    })()
  });

  const baseEvents = [
    eventFor(1, allItems[0]!, 'user.message'),
    eventFor(2, allItems[1]!, 'call.settled'),
    eventFor(3, allItems[2]!, 'call.settled'),
    eventFor(4, allItems[3]!, 'call.settled'),
    eventFor(6, allItems[5]!, 'run.unknown'),
    eventFor(7, allItems[6]!, 'user.message')
  ];
  const initial = sessionViewReducer(initialSessionViewState, {
    type: 'detailLoaded',
    detail,
    items: allItems,
    conversationEvents: baseEvents
  });

  const view = render(<SessionTimeline state={initial} draft={false} onSurfaceApplied={vi.fn()} />);
  const round1 = view.container.querySelectorAll('.sess-round')[0] as HTMLElement;
  const disclosure = round1.querySelector('button[aria-expanded]');
  if (disclosure?.getAttribute('aria-expanded') === 'false') fireEvent.click(disclosure);
  expect(
    within(round1).getByRole('button', { name: '操作组：正在使用工具 file.read' })
  ).toBeTruthy();

  // Event-only backfill reveals the already-hydrated ctrl:run-1 item without changing item refs.
  const backfilled = sessionViewReducer(initial, {
    type: 'itemsLoaded',
    items: [],
    conversationEvents: [
      ...baseEvents.slice(0, 4),
      eventFor(5, allItems[4]!, 'run.settled'),
      ...baseEvents.slice(4)
    ]
  });
  view.rerender(<SessionTimeline state={backfilled} draft={false} onSurfaceApplied={vi.fn()} />);
  const round1After = view.container.querySelectorAll('.sess-round')[0] as HTMLElement;
  expect(
    within(round1After).getByRole('button', { name: '操作组：1 项进行中，调用 1 次工具' })
  ).toBeTruthy();
});
