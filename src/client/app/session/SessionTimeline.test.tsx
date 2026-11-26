import { projectSessionFixture } from '../../shared/test/session-process';
import { projectSessionProcess } from '@keeco/session/process-projection';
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

import { act, cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { MemoryRouter, Route, Routes, useLocation } from 'react-router-dom';
import SessionTimeline from './SessionTimeline';
import { SessionAccessProvider, remoteSessionLink, useRemoteSession } from './SessionAccess';
import { externalAgentNames } from '@keeco/contracts';
import { externalAgentProfile } from '../../shared/assets/logos/coding-agents';
import { initialSessionViewState, sessionViewReducer } from './sessionReducer';
import type { SessionDetail, SessionItemView } from './types';
import * as sessionApi from './sessionApi';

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

it('reveals the executing revision and only links the visible human request for that Run', () => {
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
  fireEvent.click(screen.getByText('查看答复来源'));
  const details = screen.getByLabelText('答复来源');
  expect(within(details).getByText('published-version')).toBeTruthy();
  expect(within(details).getByText(/ditor-id/)).toBeTruthy();
  expect(
    view.container.querySelector('[data-item-id="input:brief"] [title="editor-id"]')
  ).toBeTruthy();
  expect(
    within(details).getByRole('link', { name: '查看原始请求' }).getAttribute('href')
  ).toContain('highlightItem=input%3Abrief');
  view.rerender(<SessionTimeline {...props} state={stateWith([answer, unrelated])} />);
  expect(screen.queryByRole('link', { name: '查看原始请求' })).toBeNull();
  expect(screen.getByText('当前可见记录中没有关联的成员请求。')).toBeTruthy();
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
  fireEvent.click(screen.getByText('查看答复来源'));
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
  const progressHint = '你可以直接说「继续」，也可以补充新的要求。';
  const retryHint = '你可以稍后在这段对话里说「再试一次」，不用重新输入刚才的请求。';
  function expectFailureCard(card: HTMLElement, title: string, description: string) {
    expect(within(card).getByText(title)).toBeTruthy();
    expect(within(card).getByText(description)).toBeTruthy();
  }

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
    const snapshot = stateWith([
      item('input:one', 'user_message', {
        inputSeq: 1,
        excerpt: '@REPORT 查看报告',
        plugins: [{ name: 'Report', version: '1.0', operations: ['read'] }]
      })
    ]);
    render(<SessionTimeline draft={false} onSurfaceApplied={vi.fn()} state={snapshot} />);
    const reference = screen.getByRole('button', { name: '插件：Report' });
    expect(reference.closest('.sess-message-bubble')?.textContent).toBe('REPORT 查看报告');
    fireEvent.click(reference);
    fireEvent.click(await screen.findByRole('button', { name: '查看详情' }));
    expect(screen.getByRole('dialog', { name: '插件详情' })).toBeTruthy();
    expect(screen.queryByRole('button', { name: '移除引用' })).toBeNull();
    expect(screen.getByText('read')).toBeTruthy();
    expect(screen.queryByText('write')).toBeNull();
  });

  it('adds a sealed plugin logo inside the message when no mention was typed', () => {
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
    expect(
      chip.closest('.sess-message-bubble')?.querySelector('.session-message-plugin-body')
        ?.textContent
    ).toBe('发给 a@Reports.example');
  });

  it('fits a prefix and its overflow button in two rows while keeping inline references in the body', async () => {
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
        '待办',
        'LinkeeMem',
        '+2'
      ]);
      expect(screen.getByRole('button', { name: '插件：Office' }).parentElement?.textContent).toBe(
        '用 Office 整理简报'
      );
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

  it.each(['task_blocked', 'bridge_settled_failed'])(
    'distinguishes a saved blocked answer from an interrupted reply (%s)',
    (code) => {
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
              failure: { code, message: summary }
            })
          ])}
        />
      );
      expectFailureCard(
        screen.getByRole('status'),
        '任务未完成',
        '你可以补充相关信息，或告诉 KeeCo 换一种做法。'
      );
      expect(screen.queryByText('这次回复未完成')).toBeNull();
      expect(screen.queryByText('本次执行未完成，请检查运行记录后重新发送。')).toBeNull();
      expect(screen.getByText(summary)).toBeTruthy();
    }
  );
  it('summarizes page narration only when a matching tool call saved the page', () => {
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
    expect(narration?.open).toBe(false);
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
    fireEvent.click(screen.getByRole('button', { name: /操作组/ }));
    assertProcess();
    expect(Object.keys(settled.items)).toEqual(
      expect.arrayContaining(traces.map((row) => row.itemId))
    );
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
    const toggle = screen.getByRole('button', { name: /操作组/ });
    expect(toggle.getAttribute('aria-expanded')).toBe('false');
    fireEvent.click(toggle);
    view.rerender(<SessionTimeline {...props} state={finished} />);
    expect(toggle.getAttribute('aria-expanded')).toBe('true');
    expect(screen.getByText('已完成核对。')).toBeTruthy();
    expect(view.container.querySelector('[data-process-item-id="read"]')).toBe(toolNode);
    view.unmount();
    render(<SessionTimeline {...props} state={finished} />);
    for (const turn of document.querySelectorAll<HTMLButtonElement>(
      '[data-turn-process][aria-expanded="false"]'
    ))
      fireEvent.click(turn);
    expect(screen.getByRole('button', { name: /操作组/ }).getAttribute('aria-expanded')).toBe(
      'true'
    );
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
    render(<SessionTimeline {...props} tail={<p>会话状态</p>} />);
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
  it('loads history near the top without a button or concurrent duplicate requests', async () => {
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
    scroll.scrollTop = 241;
    fireEvent.scroll(scroll);
    expect(loadOlder).not.toHaveBeenCalled();
    scroll.scrollTop = 240;
    // Near both ends of a short viewport, browsing history takes priority over bottom-follow.
    Object.defineProperty(scroll, 'scrollHeight', { value: 700, configurable: true });
    fireEvent.scroll(scroll);
    fireEvent.scroll(scroll);
    expect(loadOlder).toHaveBeenCalledTimes(1);
    expect(scroll.scrollTop).toBe(240);
    expect(screen.getByRole('button', { name: '滚动到底部' })).toBeTruthy();
    await act(async () => finish());
    view.rerender(<SessionTimeline {...props} hasOlder loadingOlder />);
    fireEvent.scroll(scroll);
    expect(screen.getByRole('status').textContent).toBe('正在加载历史消息…');
    expect(loadOlder).toHaveBeenCalledTimes(1);
    view.rerender(<SessionTimeline {...props} hasOlder={false} />);
    fireEvent.scroll(scroll);
    expect(loadOlder).toHaveBeenCalledTimes(1);
  });

  it('loads and retries at the top on upward trackpad input without a scroll event', async () => {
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
    // A handled failure can leave the same page and position; another gesture retries.
    fireEvent.wheel(scroll, { deltaY: -0.5 });
    expect(onLoadOlder).toHaveBeenCalledTimes(2);
    await act(async () => finish());
    view.rerender(<SessionTimeline {...props} loadingOlder />);
    fireEvent.wheel(scroll, { deltaY: -1 });
    view.rerender(<SessionTimeline {...props} hasOlder={false} />);
    fireEvent.wheel(scroll, { deltaY: -1 });
    expect(onLoadOlder).toHaveBeenCalledTimes(2);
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

  it('keeps a normal reply uninterrupted by its automatic completion receipt', () => {
    const items = [
      item('input1', 'user_message', { text: '你好', inputSeq: 1 }),
      item('decision1', 'notice', {
        runId: 'r1',
        sourceInputSeq: 1,
        lastEventType: 'decision.recorded',
        decision: {
          point: 'agent.turn.complete',
          providerKind: 'rule',
          choice: 'complete',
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
    expect(screen.queryByText(/完成判断|确认完成/)).toBeNull();
    expect(container.querySelector('[data-kind="decision"]')).toBeNull();
    expect(container.querySelectorAll('.sess-turn')).toHaveLength(1);
  });

  it('keeps the applied human completion receipt below the answer it confirmed', () => {
    const answer = '会议录音已保存，负责人待确认。';
    const items = [
      item('reply1', 'agent_message', { runId: 'r1', text: answer }),
      item('decision1', 'notice', {
        runId: 'r1',
        lastEventType: 'decision.recorded',
        decision: {
          id: 'd1',
          point: 'agent.turn.complete',
          providerKind: 'human',
          choice: 'complete',
          status: 'applied'
        }
      })
    ];
    const { container } = render(
      <SessionTimeline state={stateWith(items)} draft={false} onSurfaceApplied={vi.fn()} />
    );
    const receipt = container.querySelector('[data-kind="decision"]');
    expect(receipt).not.toBeNull();
    expect(
      screen.getByText(answer).compareDocumentPosition(receipt!) & Node.DOCUMENT_POSITION_FOLLOWING
    ).toBeTruthy();
    expect(receipt!.closest('.sess-process')).toBeNull();
  });

  it('shows an unknown model failure once without presenting automatic termination as recovery', () => {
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
      item('decision1', 'notice', {
        runId: 'r1',
        sourceInputSeq: 1,
        lastEventType: 'decision.recorded',
        decision: {
          point: 'agent.failure.recover',
          providerKind: 'rule',
          choice: 'propagate',
          status: 'applied'
        }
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
    expectFailureCard(within(turn).getByRole('status'), '模型没能完成这次回复', retryHint);
    expect(turn.textContent).toBe('模型没能完成这次回复' + retryHint);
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
    { code: 'bridge_settled_failed', message: 'provider_authentication_failed' },
    { code: 'provider_authentication_failed' },
    { code: 'model provider HTTP 401' },
    { code: 'model_unavailable', message: 'model provider HTTP 401' },
    { code: 'bridge_settled_failed', message: 'model provider HTTP 400' },
    { code: 'provider_http_error', message: 'model provider HTTP 400 (1210)' }
  ])('shows one model error card for live and historical provider failures (%j)', (failure) => {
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
    expectFailureCard(screen.getByRole('status'), '模型没能完成这次回复', retryHint);
    expect(screen.queryByText(/HTTP|1210|复制问题信息|查看详情/)).toBeNull();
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

  it('continues from the completed browser read belonging to the interrupted run', async () => {
    const read = (runId: string, callId: string, text: string) =>
      item(callId, 'call', {
        runId,
        callId,
        tool: 'browser.read',
        status: 'succeeded',
        receipt: { output: { text } }
      });
    const onContinueRead = vi.fn().mockResolvedValue(undefined);
    const settlement = item('run:r1', 'notice', {
      runId: 'r1',
      lastEventType: 'run.settled',
      status: 'failed',
      failure: { code: 'recovery_unavailable' }
    });
    const other = [read('r2', 'other', '其他网页'), read('r1', 'empty', '')];
    const renderRows = (rows: SessionItemView[]) => (
      <SessionTimeline
        state={stateWith([...rows, settlement])}
        draft={false}
        onSurfaceApplied={vi.fn()}
        onContinueRead={onContinueRead}
      />
    );
    const { rerender } = render(renderRows(other));
    expect(screen.queryByRole('button', { name: '基于已读内容继续' })).toBeNull();
    rerender(renderRows([read('r1', 'saved', '网页正文'), ...other]));
    expect(screen.getByText('已读取的网页内容已保留。')).toBeTruthy();
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: '基于已读内容继续' }));
    });
    expect(onContinueRead).toHaveBeenCalledExactlyOnceWith('saved');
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
    expectFailureCard(screen.getByRole('status'), '模型没能完成这次回复', progressHint);
    expect(JSON.stringify([partial, settlement])).toBe(before);
  });
  it.each([
    ['provider_empty_completion', 'model provider finished without an answer or tool call'],
    [undefined, 'model provider response carried no message'],
    ['provider_invalid_response', 'model provider response carried no message'],
    ['provider_stream_interrupted', 'model provider stream ended before the completion finished']
  ])('shows only the card for a reasoning-only model failure (%s)', (code, message) => {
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
    expectFailureCard(screen.getByRole('status'), '模型没能完成这次回复', retryHint);
    expect(screen.getByRole('status').textContent).not.toMatch(/已自动重试|只给出了思考/);
    expect(screen.queryByText(message)).toBeNull();
    expect(screen.queryByRole('group', { name: '回复操作' })).toBeNull();
    expect(screen.queryByRole('button', { name: '从这里分支' })).toBeNull();
    expect(screen.getByRole('button', { name: '回到此检查点' })).toBeTruthy();
  });
  it.each(['full', 'assistant'] as const)(
    'replaces the process with one card only after an incomplete turn settles (%s)',
    (presentation) => {
      const steps = [
        item('request', 'user_message', { text: '审阅发布文档', inputSeq: 1 }),
        item('thought', 'agent_message', {
          runId: 'r1',
          sourceInputSeq: 1,
          reasoningSummary: '正在比对项目资料。'
        }),
        item('search', 'call', { runId: 'r1', tool: 'project.files.search', status: 'failed' }),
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
          failure: { code: 'bridge_settled_failed' }
        })
      ]);
      view.rerender(<SessionTimeline {...props} state={state} />);
      const turn = screen.getByRole('article', { name: 'KeeCo 的回复' });
      expectFailureCard(within(turn).getByRole('status'), '这次回复未完成', retryHint);
      expect(turn.textContent).toBe('这次回复未完成' + retryHint);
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
        item('parent', 'call', { runId: 'r1', tool: 'project.files.search', status: 'failed' }),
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
      const progress = within(turn).getByRole('button', { name: /已查看可用能力/ });
      expect(progress.getAttribute('aria-expanded')).toBe('false');
      fireEvent.click(progress);
      expect(turn.querySelectorAll('[data-process-item-id="child"]')).toHaveLength(1);
      expect(turn.querySelector('[data-process-item-id="parent"]')).toBeNull();
      const plugin = within(turn).getByText('载入插件 知识订阅');
      const message = within(turn).getByText('已整理目录。');
      const file = await within(turn).findByRole('button', { name: /目录\.txt/ });
      const failure = within(turn).getByRole('status');
      expectFailureCard(
        failure,
        '模型没能完成这次回复',
        '文件已经生成，可以先打开看看。需要调整的话，告诉我想改哪里就好。'
      );
      const order = [progress, plugin, message, file, failure];
      for (const [index, element] of order.slice(1).entries()) {
        expect(
          order[index]!.compareDocumentPosition(element) & Node.DOCUMENT_POSITION_FOLLOWING
        ).toBeTruthy();
      }
    }
  );
  it('explains a recorded supplement refusal without exposing its internal code', () => {
    render(
      <SessionTimeline
        state={stateWith([
          item('user', 'user_message', {
            text: '补充来源',
            rejected: true,
            reason: 'steer_not_supported'
          })
        ])}
        draft={false}
        onSurfaceApplied={vi.fn()}
      />
    );
    expect(screen.getByText('补充来源')).toBeTruthy();
    expect(
      screen.getByText('当前执行流程无法在运行中接收补充。请将这条消息排入下一轮。')
    ).toBeTruthy();
    expect(screen.queryByText('steer_not_supported')).toBeNull();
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
    render(
      <SessionTimeline
        state={stateWith([
          item('plan:r1', 'plan', {
            runId: 'r1',
            status: 'active',
            steps: [
              { text: '收集资料', status: 'completed' },
              { text: '撰写初稿', status: 'in_progress' },
              { text: '校对', status: 'pending' }
            ]
          })
        ])}
        draft={false}
        onSurfaceApplied={vi.fn()}
      />
    );
    const plan = screen.getByRole('region', { name: '计划' });
    expect(plan.textContent).toContain('1/3');
    fireEvent.click(within(plan).getByRole('button', { name: '计划' }));
    const steps = screen.getAllByRole('listitem').map((step) => step.textContent);
    expect(steps).toEqual(['已完成收集资料', '进行中撰写初稿', '待处理校对']);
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
    expect(screen.getByRole('button', { name: /操作组/ }).getAttribute('aria-expanded')).toBe(
      'false'
    );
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
        status: 'failed'
      })
    );
    const settled = stateWith(items);
    view.rerender(<SessionTimeline {...props} state={settled} />);
    const plan = screen.getByRole('region', { name: '计划' });
    expect(plan.textContent).toContain('2/3 · 澄清主题');
    expect(plan.hasAttribute('data-live')).toBe(false);
    fireEvent.click(within(plan).getByRole('button', { name: '计划' }));
    expect(
      within(plan)
        .getAllByRole('listitem')
        .map((step) => step.textContent)
    ).toEqual(['已完成读取目录', '已完成澄清主题']);
    expect(screen.queryByText('执行测试')).toBeNull();
    expectFailureCard(screen.getByRole('status'), '这次回复未完成', progressHint);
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
    expect(turn.textContent).toContain('正在思考');
    expect(turn.lastElementChild?.className).toBe('sess-live');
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
    const groups = within(turn).getAllByRole('button', { name: /操作组/ });
    expect(groups).toHaveLength(2);
    expect(groups.every((group) => group.getAttribute('aria-expanded') === 'false')).toBe(true);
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
  it('leaves the running checklist to the status row and keeps it as the record once the turn ends', async () => {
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
    const props = { draft: false, onSurfaceApplied: vi.fn(), hoistLivePlan: true };
    const view = render(
      <SessionTimeline {...props} state={stateWith(items, { liveRun: { id: 'r1' } })} />
    );
    const turn = screen.getByRole('article', { name: 'KeeCo 的回复' });
    expect(within(turn).queryByRole('region', { name: '计划' })).toBeNull();
    expect(turn.textContent).not.toContain('排行程');
    expect(turn.querySelector('[data-process-item-id="c2"]')).toBeTruthy();
    items.push(
      item('run:r1', 'notice', {
        runId: 'r1',
        answeringInputSeq: 1,
        lastEventType: 'run.settled',
        status: 'succeeded'
      })
    );
    view.rerender(<SessionTimeline {...props} state={stateWith(items)} />);
    const toggle = screen.getByRole('button', { name: '工作过程' });
    if (toggle.getAttribute('aria-expanded') === 'false') fireEvent.click(toggle);
    const plan = await screen.findByRole('region', { name: '计划' });
    expect(plan.textContent).toContain('1/2');
    expect(plan.hasAttribute('data-live')).toBe(false);
  });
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
          toolName: 'session.office'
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
    const group = screen.getByRole('button', { name: /操作组/ });
    expect(group.getAttribute('aria-expanded')).toBe('false');
    fireEvent.click(group);
    const card = screen.getByRole('region', { name: /正在准备写入/ });
    expect(card.textContent).not.toContain('<h1>上海三日游');
    expect(card.textContent).toMatch(/\d+ B · 3 行/);
    const turn = screen.getByRole('article', { name: 'KeeCo 的回复' });
    expect(within(turn).getByRole('region', { name: '处理过程' }).contains(card)).toBe(true);
    expect(turn.querySelectorAll('.sess-live-dot')).toHaveLength(1);
    expect(turn.querySelectorAll('.sess-live-elapsed')).toHaveLength(1);
    const recorded = sessionViewReducer(state, {
      type: 'itemsLoaded',
      items: [
        item('native-call:r1:tool:t1', 'call', {
          runId: 'r1',
          sourceInputSeq: 1,
          tool: 'session.office',
          status: 'running'
        })
      ]
    });
    rerender(<SessionTimeline state={recorded} draft={false} onSurfaceApplied={vi.fn()} />);
    expect(screen.queryByRole('region', { name: /正在准备写入/ })).toBeNull();
  });
  it('keeps public thinking collapsed until expanded and preserves the reader’s choice while streaming', async () => {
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
    expect(details()?.getAttribute('aria-expanded')).toBe('false');
    expect(
      view.container.querySelector('[data-variant="think"]')?.hasAttribute('data-preview')
    ).toBe(true);
    expect(screen.getByText('核对')).toBeTruthy();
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
    expect(details()?.getAttribute('aria-expanded')).toBe('true');
    view.unmount();
    const finished = stateWith([
      item('message', 'agent_message', {
        runId: 'r1',
        text: '答复',
        reasoningSummary: '核对条件。'
      })
    ]);
    const restored = render(<SessionTimeline {...props} state={finished} />);
    const summary = restored.getByRole('button', { name: '思考过程' });
    expect(summary.getAttribute('aria-expanded')).toBe('false');
    fireEvent.click(screen.getByText('思考过程'));
    expect(summary.getAttribute('aria-expanded')).toBe('true');
    expect(screen.getByText('核对条件。')).toBeTruthy();
  });
  it('shows the answer once when the published reasoning summary is the same text', async () => {
    const state = stateWith([
      item('message', 'agent_message', { runId: 'r1', text: '答复', reasoningSummary: '答复' })
    ]);
    render(<SessionTimeline state={state} draft={false} onSurfaceApplied={vi.fn()} />);
    expect(await screen.findAllByText('答复')).toHaveLength(1);
    fireEvent.click(screen.getByRole('button', { name: '思考过程' }));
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
    expect(screen.getByText('正在思考')).toBeTruthy();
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
    expect(screen.getByText('正在思考')).toBeTruthy();
    expect(screen.queryByText('正在回复')).toBeNull();
    const thinking = view.container.querySelector('.sess-reasoning') as HTMLDetailsElement;
    expect(thinking).toBeNull();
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
    expect(screen.getByText('正在回复')).toBeTruthy();
    expect(thinking).toBeNull();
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
    expect(view.container.querySelector('.sess-reasoning')).toBe(thinking);
    expect(thinking).toBeNull();
    view.unmount();
    const reload = render(<SessionTimeline {...props} state={finished} />);
    expect(reload.container.querySelector('.sess-live-dot')).toBeNull();
    expect(screen.getByText('加载资料插件').closest('[hidden]')).not.toBeNull();
    fireEvent.click(screen.getByRole('button', { name: '工作过程' }));
    expect(screen.getByText('加载资料插件').closest('[hidden]')).toBeNull();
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
    expect(screen.queryByText('思考过程')).toBeNull();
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
    expect(screen.getByText('思考过程')).toBeTruthy();
    expect(screen.getByText('读取').tagName).toBe('STRONG');
    expect(screen.queryByText('生成回复')).toBeNull();
    expect(screen.queryByRole('region', { name: '结果' })).toBeNull();
    expect(screen.getByText('需要核对来源。')).toBeTruthy();
  });
  it('keeps tool tool rows within their reply boundaries and opens details in place', () => {
    render(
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
    expect(screen.queryByRole('button', { name: /规范化文本/ })).toBeNull();
    for (const turn of document.querySelectorAll<HTMLButtonElement>(
      '[data-turn-process][aria-expanded="false"]'
    ))
      fireEvent.click(turn);
    fireEvent.click(screen.getAllByRole('button', { name: /操作组/ })[1]!);
    expect(screen.getByRole('button', { name: /规范化文本/ }).getAttribute('aria-expanded')).toBe(
      'false'
    );
    expect(screen.queryByRole('region', { name: '结果' })).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: /规范化文本/ }));
    expect(screen.getByRole('region', { name: '执行输出' }).textContent).toContain('hello');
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
    expect(screen.getByText('查找文件').closest('[hidden]')).not.toBeNull();
    for (const turn of document.querySelectorAll<HTMLButtonElement>(
      '[data-turn-process][aria-expanded="false"]'
    ))
      fireEvent.click(turn);
    fireEvent.click(screen.getByRole('button', { name: /操作组/ }));
    expect(screen.getByText('查找文件')).toBeTruthy();
    // One timeline, not a second message list.
    expect(screen.getAllByLabelText('会话时间线')).toHaveLength(1);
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
    expect(screen.getByRole('button', { name: /阅读网页 · 等待确认/ })).toBeTruthy();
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
        fireEvent.click(screen.getByRole('button', { name: /操作组/ }));
        expect(container.querySelector('.sess-question-results')).toBe(groups[0]);
        expect(
          groups[0]!.compareDocumentPosition(screen.getByText('查找文件')) &
            Node.DOCUMENT_POSITION_FOLLOWING
        ).toBeTruthy();
        expect(
          screen.getByText('查找文件').compareDocumentPosition(groups[1]!) &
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
    expect(screen.getByText('email · a@example.com · 已送达')).toBeTruthy();
    expect(screen.getByText('export · exports/2026 · 发送失败')).toBeTruthy();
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
    expect(screen.getByText('export · exports/q4 · 待发送')).toBeTruthy();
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

it('renders paused goal recovery guidance without raw admission diagnostics', () => {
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
    />
  );
  const goal = screen.getByRole('region', { name: '目标' });
  expect(goal.textContent).toContain('等待处理');
  expect(goal.textContent).toContain('检查模型连接与授权');
  expect(goal.textContent).toContain('目标与续行');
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
        tool: 'session.meeting.next',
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
      tool: 'session.meeting.read',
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
      tool: 'session.meeting.next',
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
      approval: { status: 'approved', requestDigest: 'd', decidedBy: 'human' }
    }
  };
  view.rerender(<SessionTimeline {...props} state={stateWith([decided], active)} />);
  const card = screen.getByLabelText('授权结果');
  expect(card.textContent).toContain('创建文档 · 全景.pptx');
  expect(card.textContent).toContain('已允许');
  expect(within(card).getByText('授权')).toBeTruthy();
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

it('keeps a human continuation visible when its existing run is contributed as background', () => {
  const state = stateWith([
    item('background', 'notice', { origin: 'meeting-organizer', inputSeq: 1, text: '自动整理' }),
    item('background-call', 'call', {
      runId: 'meeting-run',
      sourceInputSeq: 1,
      tool: 'session.meeting.next',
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

it('skips re-rendering settled historical rounds during preview deltas and re-renders when restore/items change', () => {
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

  // Policy revision change resets navCacheRef cleanly without retaining stale settled excerpts.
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
