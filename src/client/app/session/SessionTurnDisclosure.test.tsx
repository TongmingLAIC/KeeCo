import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import { MemoryRouter, useLocation } from 'react-router-dom';
import { withSessionProcess } from '@keeco/session/process-projection';
import type { SessionItemView } from './types';
import { initialSessionViewState, type SessionViewState } from './sessionReducer';
import SessionTimeline from './SessionTimeline';
import { SessionConversationPane } from './SessionConversationPane';
import { revealHighlightSource } from './highlightsShared';

afterEach(() => {
  cleanup();
  sessionStorage.clear();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

const record = (
  id: string,
  kind: SessionItemView['kind'],
  payload: Record<string, unknown>,
  sessionId = 'session'
) =>
  withSessionProcess({
    itemId: id,
    sessionId,
    kind,
    parentItemId: null,
    revision: 1,
    throughCursor: '1',
    audience: 'members',
    payload
  });
const snapshot = (items: SessionItemView[]): SessionViewState => ({
  ...initialSessionViewState,
  status: 'ready',
  connection: 'live',
  items: Object.fromEntries(items.map((item) => [item.itemId, item])),
  itemOrder: items.map((item) => item.itemId)
});
const props = { draft: false, onSurfaceApplied: vi.fn() };
const hidden = (text: string) => screen.getByText(text).closest('[hidden]') !== null;
const turnButton = () => document.querySelector<HTMLButtonElement>('[data-turn-process]')!;

function records(provider: 'DSH' | 'Codex', sessionId = 'session') {
  const origin =
    provider === 'DSH'
      ? { runId: 'run' }
      : {
          historical: true,
          observation: 'current',
          externalActivity: { provider: 'codex', threadId: 'thread', turnId: 'turn' }
        };
  return [
    record(
      'progress',
      'agent_message',
      { ...origin, phase: 'commentary', text: '先核对来源', status: 'succeeded' },
      sessionId
    ),
    record('tool', 'call', { ...origin, tool: 'files.read', status: 'succeeded' }, sessionId),
    record(
      'reply',
      'agent_message',
      {
        ...origin,
        ...(provider === 'Codex' ? { phase: 'final_answer' } : {}),
        text: '两份记录一致',
        status: 'succeeded'
      },
      sessionId
    ),
    record(
      'finish',
      'notice',
      {
        ...origin,
        ...(provider === 'DSH'
          ? { lastEventType: 'run.settled', resultItemId: 'reply' }
          : { externalTurn: true }),
        status: 'succeeded'
      },
      sessionId
    )
  ];
}

it.each([true, false])(
  'opens short read history directly and keeps reply options (desktop=%s)',
  (desktop) => {
    const calls = ['项目计划.md', '发布清单.md'].map((path) =>
      record(path, 'call', {
        runId: 'run',
        tool: 'files.read',
        status: 'succeeded',
        receipt: { parameters: { path } }
      })
    );
    render(
      <SessionConversationPane desktop={desktop} onMobileActions={desktop ? undefined : vi.fn()}>
        <SessionTimeline {...props} state={snapshot([...calls, ...records('DSH').slice(2)])} />
      </SessionConversationPane>
    );
    expect(screen.queryByText('KeeCo')).toBeNull();
    const toggle = screen.getByRole('button', { name: '已查阅 2 项' });
    expect(toggle.getAttribute('aria-expanded')).toBe('false');
    fireEvent.click(toggle);
    expect(hidden('项目计划.md')).toBe(false);
    expect(hidden('发布清单.md')).toBe(false);
    fireEvent.click(toggle);
    expect(hidden('两份记录一致')).toBe(false);
    expect(screen.getByRole('button', { name: '点赞' })).toBeTruthy();
  }
);

it.each([true, false])(
  'opens completed capability lookups without exposing tool definitions (desktop=%s)',
  (desktop) => {
    const run = { runId: 'run', status: 'succeeded' };
    const steps = [
      record('load', 'call', {
        ...run,
        tool: 'tools.load',
        conversation: {
          ...run,
          version: 1,
          kind: 'tool',
          role: 'progress',
          title: 'tools.load',
          visibility: 'trajectory'
        },
        receipt: {
          parameters: { query: '创建演示文稿', rawArguments: 'internal.args' },
          output: {
            loadedTools: ['internal.create', 'internal.export'],
            nextAction: 'internal.instructions',
            tools: [{ inputSchema: 'internal.schema' }]
          }
        }
      }),
      record('search', 'call', {
        ...run,
        tool: 'plugins.search',
        receipt: {
          parameters: { query: '模板' },
          output: { items: [], unavailableSources: ['catalog'] }
        }
      }),
      record('readback', 'call', { ...run, tool: 'agent.result' }),
      ...records('DSH').slice(2)
    ];
    const { container } = render(
      <SessionConversationPane desktop={desktop} onMobileActions={desktop ? undefined : vi.fn()}>
        <SessionTimeline {...props} state={snapshot(steps)} />
      </SessionConversationPane>
    );
    expect(turnButton().getAttribute('aria-expanded')).toBe('false');
    fireEvent.click(turnButton());
    const group = container.querySelector<HTMLButtonElement>('[data-process-activity]');
    if (group?.getAttribute('aria-expanded') === 'false') fireEvent.click(group);
    fireEvent.click(screen.getByRole('button', { name: /创建演示文稿.*2 个匹配/ }));
    fireEvent.click(screen.getByRole('button', { name: /模板.*能力目录暂不可用/ }));
    expect(container.textContent).not.toMatch(
      /internal\.|tools\.load|plugins\.search|rawArguments|读取完整结果/
    );
  }
);

it.each([true, false])(
  'keeps public summaries and failed attempts after a recovery failure (desktop=%s)',
  (desktop) => {
    const run = { runId: 'run', answeringInputSeq: 1 };
    const steps = [
      record('input', 'user_message', { inputSeq: 1, text: '更新演示稿' }),
      record('summary', 'agent_message', {
        ...run,
        status: 'succeeded',
        reasoning: 'private reasoning',
        reasoningSummaryLength: '核对章节顺序。'.length,
        reasoningSummary: '核对章节顺序。',
        lastEventType: 'agent.message.committed'
      }),
      ...['succeeded', 'failed', 'external-unknown'].map((status) =>
        record(status, 'call', {
          ...run,
          tool: 'office.use',
          status,
          lastEventType: 'call.updated'
        })
      ),
      record('end', 'notice', {
        ...run,
        lastEventType: 'run.settled',
        status: 'failed',
        failure: { code: 'recovery_unavailable', message: 'internal diagnostic' }
      })
    ];
    const { container } = render(
      <SessionConversationPane desktop={desktop} onMobileActions={desktop ? undefined : vi.fn()}>
        <SessionTimeline {...props} state={snapshot(steps)} />
      </SessionConversationPane>
    );
    const group = container.querySelector<HTMLButtonElement>('[data-process-activity]');
    if (group?.getAttribute('aria-expanded') === 'false') fireEvent.click(group);
    expect(
      [...container.querySelectorAll('[data-process-item-id]')].map((row) =>
        row.getAttribute('data-process-item-id')
      )
    ).toEqual(['summary', 'succeeded', 'failed', 'external-unknown']);
    expect(hidden('核对章节顺序。')).toBe(false);
    expect(hidden('执行失败')).toBe(false);
    expect(container.textContent).not.toContain('private reasoning');
    expect(container.textContent).not.toContain('internal diagnostic');
  }
);

it.each([true, false])(
  'folds each finished group during a live turn and preserves a manual reopen (desktop=%s)',
  (desktop) => {
    const read = (path: string, status = 'succeeded') =>
      record(path, 'call', {
        runId: 'run',
        tool: 'files.read',
        status,
        receipt: { parameters: { path } }
      });
    const first = read('计划.md');
    const pair = [first, read('进度.md')];
    const failed = [...pair, read('结论.md', 'failed')];
    const timeline = (steps: SessionItemView[], settled = false) => {
      const items = [records('DSH')[0]!, ...steps];
      if (settled) items.push(...records('DSH').slice(2));
      const state = snapshot(items);
      if (!settled) state.liveRun = { runId: 'run', status: 'running' };
      return (
        <SessionConversationPane desktop={desktop} onMobileActions={desktop ? undefined : vi.fn()}>
          <SessionTimeline {...props} state={state} />
        </SessionConversationPane>
      );
    };
    const view = render(timeline([first]));
    expect(hidden('计划.md')).toBe(false);
    view.rerender(timeline([first, read('进度.md', 'running')]));
    const group = () => view.container.querySelector<HTMLButtonElement>('[data-process-activity]')!;
    expect(group().getAttribute('aria-expanded')).toBe('true');
    expect(hidden('计划.md')).toBe(false);
    view.rerender(timeline(pair));
    expect(group().getAttribute('aria-expanded')).toBe('false');
    expect(hidden('进度.md')).toBe(true);
    view.rerender(timeline([...pair, read('结论.md', 'running')]));
    expect(group().getAttribute('aria-expanded')).toBe('true');
    view.rerender(timeline(failed));
    expect(group().getAttribute('aria-expanded')).toBe('false');
    expect(group().textContent).toBe('已查阅 2 项，1 项失败');
    expect(hidden('结论.md')).toBe(true);
    fireEvent.click(group());
    const calls = [...failed, read('补充.md')];
    view.rerender(timeline(calls));
    expect(hidden('补充.md')).toBe(false);
    view.rerender(timeline(calls, true));
    expect(hidden('进度.md')).toBe(false);
    expect(turnButton().getAttribute('aria-expanded')).toBe('true');
    view.rerender(
      <SessionConversationPane desktop={desktop} onMobileActions={desktop ? undefined : vi.fn()}>
        <SessionTimeline
          {...props}
          state={snapshot([
            records('DSH')[0]!,
            ...calls,
            ...records('DSH').slice(2),
            record('next', 'user_message', { inputSeq: 2, text: '继续核对' })
          ])}
        />
      </SessionConversationPane>
    );
    expect(hidden('进度.md')).toBe(true);
    expect(hidden('先核对来源')).toBe(false);
    fireEvent.click(turnButton());
    expect(hidden('进度.md')).toBe(false);
  }
);

it.each([true, false])(
  'preserves the reading choice as live operations join a group (desktop=%s)',
  (desktop) => {
    const calls = ['计划.md', '进度.md', '结论.md'].map((path) =>
      record(path, 'call', {
        runId: 'run',
        tool: 'files.read',
        status: 'succeeded',
        receipt: { parameters: { path } }
      })
    );
    const timeline = (count: number, settled = false) => {
      const items = [records('DSH')[0]!, ...calls.slice(0, count)];
      if (settled) items.push(...records('DSH').slice(2));
      const state = snapshot(items);
      if (!settled) state.liveRun = { runId: 'run', status: 'running' };
      return (
        <SessionConversationPane desktop={desktop} onMobileActions={desktop ? undefined : vi.fn()}>
          <SessionTimeline {...props} state={state} />
        </SessionConversationPane>
      );
    };
    const view = render(timeline(1));
    expect(hidden('计划.md')).toBe(false);
    view.rerender(timeline(2));
    const group = () => view.container.querySelector<HTMLButtonElement>('[data-process-activity]')!;
    expect(group().getAttribute('aria-expanded')).toBe('true');
    expect(hidden('计划.md')).toBe(false);
    expect(hidden('进度.md')).toBe(false);
    fireEvent.click(group());
    view.rerender(timeline(3));
    expect(hidden('结论.md')).toBe(true);
    fireEvent.click(group());
    view.rerender(timeline(3, true));
    expect(hidden('进度.md')).toBe(false);
    expect(turnButton().getAttribute('aria-expanded')).toBe('true');
    view.rerender(
      <SessionConversationPane desktop={desktop} onMobileActions={desktop ? undefined : vi.fn()}>
        <SessionTimeline
          {...props}
          state={snapshot([
            records('DSH')[0]!,
            ...calls,
            ...records('DSH').slice(2),
            record('next', 'user_message', { inputSeq: 2, text: '继续核对' })
          ])}
        />
      </SessionConversationPane>
    );
    expect(hidden('进度.md')).toBe(true);
    expect(hidden('先核对来源')).toBe(false);
    fireEvent.click(turnButton());
    expect(hidden('进度.md')).toBe(false);
  }
);

it('offers one reply toolbar per turn and opens Monitor at the final reply', async () => {
  function Destination() {
    const { pathname, search, state } = useLocation();
    return <output>{pathname + search + '|' + state?.marketReturnTo?.pathname}</output>;
  }
  const items = [
    record('message:run:first', 'agent_message', { runId: 'run', text: '初稿' }),
    record('message:run:final', 'agent_message', { runId: 'run', text: '终稿' }),
    record('run:run', 'notice', {
      runId: 'run',
      lastEventType: 'run.settled',
      status: 'succeeded',
      resultItemId: 'message:run:final'
    })
  ];
  render(
    <MemoryRouter initialEntries={['/session/session']}>
      <SessionConversationPane desktop>
        <SessionTimeline {...props} state={snapshot(items)} />
      </SessionConversationPane>
      <Destination />
    </MemoryRouter>
  );
  fireEvent.click(turnButton());
  expect(hidden('初稿')).toBe(false);
  expect(screen.getAllByRole('button', { name: '复制回复' })).toHaveLength(1);
  fireEvent.click(screen.getByRole('button', { name: '查看执行过程' }));
  expect(
    await screen.findByText(
      '/market/plugins?plugin=%40keeco%2Fplugins%2Fmonitor&runId=run&itemId=message%3Arun%3Afinal&sessionId=session|/session/session'
    )
  ).toBeTruthy();
});

it('omits Monitor for a reply without a local run', () => {
  render(
    <MemoryRouter>
      <SessionConversationPane desktop>
        <SessionTimeline {...props} state={snapshot(records('Codex'))} />
      </SessionConversationPane>
    </MemoryRouter>
  );
  expect(screen.getByRole('button', { name: '复制回复' })).toBeTruthy();
  expect(screen.queryByRole('button', { name: '查看执行过程' })).toBeNull();
});

it.each(['DSH', 'Codex'] as const)(
  '%s keeps all public messages visible while folding operations on settlement and reload',
  (provider) => {
    const items = records(provider);
    const view = render(
      <SessionTimeline
        {...props}
        state={snapshot([
          ...items.slice(0, -1),
          record('finish', 'notice', { ...(items[3]!.payload as object), status: 'running' })
        ])}
      />
    );
    const progressNode = screen.getByText('先核对来源');
    const answerNode = screen.getByText('两份记录一致');
    expect(hidden('先核对来源')).toBe(false);
    view.rerender(<SessionTimeline {...props} state={snapshot(items)} />);
    expect(hidden('先核对来源')).toBe(false);
    expect(hidden('两份记录一致')).toBe(false);
    const toggle = turnButton();
    expect(toggle.getAttribute('aria-expanded')).toBe('false');
    fireEvent.click(toggle);
    expect(hidden('先核对来源')).toBe(false);
    expect(hidden('两份记录一致')).toBe(false);
    expect(screen.getByText('先核对来源')).toBe(progressNode);
    expect(screen.getByText('两份记录一致')).toBe(answerNode);
    expect(document.activeElement).toBe(toggle);
    view.unmount();
    const reload = render(<SessionTimeline {...props} state={snapshot(items)} />);
    expect(turnButton().getAttribute('aria-expanded')).toBe('true');
    fireEvent.click(turnButton());
    expect(hidden('先核对来源')).toBe(false);
    expect(hidden('两份记录一致')).toBe(false);
    // A separate session does not inherit this turn's explicit reading choice.
    reload.rerender(
      <SessionTimeline {...props} sessionKey="other" state={snapshot(records(provider, 'other'))} />
    );
    expect(turnButton().getAttribute('aria-expanded')).toBe('false');
    expect(hidden('两份记录一致')).toBe(false);
  }
);

it('folds answered questions independently of public progress text', () => {
  const items = records('DSH').filter((item) => item.kind !== 'call');
  items.splice(
    1,
    0,
    record('question', 'question', {
      askedByRun: 'run',
      question: '选择哪个范围？',
      status: 'answered',
      answer: '全部记录'
    })
  );
  render(<SessionTimeline {...props} state={snapshot(items)} />);
  expect(hidden('先核对来源')).toBe(false);
  expect(screen.getByLabelText('问题与回答').closest('[hidden]')).not.toBeNull();
  fireEvent.click(turnButton());
  expect(screen.getByLabelText('问题与回答').closest('[hidden]')).toBeNull();
  expect(
    screen.getByText('先核对来源').compareDocumentPosition(screen.getByLabelText('问题与回答')) &
      Node.DOCUMENT_POSITION_FOLLOWING
  ).toBeTruthy();
  expect(hidden('两份记录一致')).toBe(false);
});

it.each(['failed', 'canceled', 'unknown'])(
  'keeps unsuccessful or uncertain work readable (%s)',
  (status) => {
    const items = records('DSH');
    items[3] = record('finish', 'notice', {
      runId: 'run',
      lastEventType: 'run.settled',
      resultItemId: 'reply',
      status
    });
    render(<SessionTimeline {...props} state={snapshot(items)} />);
    expect(hidden('先核对来源')).toBe(false);
    expect(hidden('两份记录一致')).toBe(false);
    expect(turnButton()?.getAttribute('aria-expanded')).not.toBe('false');
  }
);

it('does not automatically hide prose when no final reply was identified', () => {
  const items = records('DSH').filter((item) => item.itemId !== 'reply');
  items[2] = record('finish', 'notice', {
    runId: 'run',
    lastEventType: 'run.settled',
    status: 'succeeded'
  });
  render(<SessionTimeline {...props} state={snapshot(items)} />);
  expect(hidden('先核对来源')).toBe(false);
});

it('follows a permanent source link without expanding unrelated operations', () => {
  vi.stubGlobal('CSS', { escape: (value: string) => value });
  render(<SessionTimeline {...props} state={snapshot(records('DSH'))} />);
  const message = screen.getByText('先核对来源').closest<HTMLElement>('[data-item-id]')!;
  const scroll = vi.fn();
  message.scrollIntoView = scroll;
  expect(hidden('先核对来源')).toBe(false);
  expect(revealHighlightSource('progress')).toBe(true);
  expect(turnButton().getAttribute('aria-expanded')).toBe('false');
  expect(hidden('先核对来源')).toBe(false);
  expect(hidden('两份记录一致')).toBe(false);
  expect(scroll).toHaveBeenCalledWith({ block: 'center', behavior: 'smooth' });
});

it('shows reported reasoning tokens on completion only when the turn has no public summary', () => {
  const model = {
    runId: 'run',
    tool: 'model.generate',
    status: 'succeeded',
    timelineAt: '2026-10-01T00:00:00Z'
  };
  const calls = [
    record('first', 'call', {
      ...model,
      detail: JSON.stringify({ usage: { reasoningTokens: 1100 } })
    }),
    record('second', 'call', { ...model, receipt: { usage: { reasoningTokens: 134 } } })
  ];
  const work = records('DSH').slice(0, 3);
  const finish = record('finish', 'notice', {
    runId: 'run',
    lastEventType: 'run.settled',
    status: 'succeeded',
    resultItemId: 'reply',
    timelineAt: '2026-10-01T00:00:07Z'
  });
  const timeline = (items: SessionItemView[]) => (
    <SessionConversationPane desktop>
      <SessionTimeline {...props} state={snapshot(items)} />
    </SessionConversationPane>
  );
  const view = render(timeline([...calls, ...work]));
  expect(screen.queryByText(/思考 .* tokens/)).toBeNull();
  view.rerender(timeline([...calls, ...work, finish]));
  expect(turnButton().textContent).toBe('用时 7 秒 · 思考 1,234 tokens');
  fireEvent.click(turnButton());
  expect(hidden('先核对来源')).toBe(false);
  const summary = record('summary', 'agent_message', {
    runId: 'run',
    status: 'succeeded',
    reasoningSummary: '已核对来源。',
    reasoningSummaryLength: 6
  });
  view.rerender(timeline([...calls, summary, ...work, finish]));
  expect(turnButton().textContent).toBe('用时 7 秒');
  expect(hidden('已核对来源。')).toBe(false);
  const zero = record('first', 'call', { ...model, receipt: { usage: { reasoningTokens: 0 } } });
  view.rerender(timeline([zero, ...work, finish]));
  expect(turnButton().textContent).toBe('用时 7 秒');
});

it('folds a final reply’s reasoning even when it is the only process content', () => {
  const items = [
    record('reply', 'agent_message', {
      runId: 'run',
      text: '核对完成',
      reasoningSummary: '已核对来源。\n\n两份记录的时间戳一致。',
      status: 'succeeded'
    }),
    record('finish', 'notice', {
      runId: 'run',
      lastEventType: 'run.settled',
      resultItemId: 'reply',
      status: 'succeeded'
    })
  ];
  const view = render(<SessionTimeline {...props} state={snapshot(items)} />);
  const answer = screen.getByText('核对完成');
  const reasoning = view.container.querySelector('.sess-reasoning')!;
  expect(turnButton().getAttribute('aria-expanded')).toBe('false');
  expect(reasoning.closest('[data-turn-process-answer]')).not.toBeNull();
  expect(hidden('核对完成')).toBe(false);
  fireEvent.click(turnButton());
  expect(reasoning.closest('[data-turn-process-answer]')).toBeNull();
  expect(screen.getByText('核对完成')).toBe(answer);
  // Opening the work process leaves every thinking block as the reader left it.
  const step = screen.getByRole('button', { name: '思考' });
  expect(step.getAttribute('aria-expanded')).toBe('false');
  expect(screen.queryByText('两份记录的时间戳一致。')).toBeNull();
  fireEvent.click(step);
  expect(screen.getByText('两份记录的时间戳一致。', { selector: 'p' })).toBeTruthy();
  fireEvent.click(turnButton());
  expect(reasoning.closest('[data-turn-process-answer]')).not.toBeNull();
  fireEvent.click(turnButton());
  expect(step.getAttribute('aria-expanded')).toBe('true');
  fireEvent.click(step);
  expect(screen.queryByText('两份记录的时间戳一致。')).toBeNull();
});

it('opens only the thinking block that was clicked, however the turn is disclosed', () => {
  const thinking = (id: string, callId: string, summary: string, text: string) =>
    record(id, 'agent_message', {
      runId: 'run',
      callId,
      phase: 'commentary',
      reasoningSummary: summary,
      text,
      status: 'succeeded'
    });
  const items = [
    thinking('step-1', 'c1', '第一步的思考。\n\n第一步的结尾。', '先核对来源'),
    record('tool', 'call', { runId: 'run', tool: 'files.read', status: 'succeeded' }),
    thinking('step-2', 'c2', '第二步的思考。\n\n第二步的结尾。', '来源一致'),
    record('reply', 'agent_message', {
      runId: 'run',
      phase: 'final_answer',
      text: '核对完成',
      reasoningSummary: '答复前的思考。\n\n答复前的结尾。',
      status: 'succeeded'
    }),
    record('finish', 'notice', {
      runId: 'run',
      lastEventType: 'run.settled',
      resultItemId: 'reply',
      status: 'succeeded'
    })
  ];
  render(<SessionTimeline {...props} state={snapshot(items)} />);
  const rows = () => screen.getAllByRole('button', { name: '思考' });
  const states = () => rows().map((row) => row.getAttribute('aria-expanded'));
  expect(states()).toEqual(['false', 'false', 'false']);
  fireEvent.click(rows()[1]!);
  expect(states()).toEqual(['false', 'true', 'false']);
  fireEvent.click(turnButton());
  expect(states()).toEqual(['false', 'true', 'false']);
  fireEvent.click(rows()[0]!);
  expect(states()).toEqual(['true', 'true', 'false']);
  expect(screen.getByText('第一步的结尾。', { selector: 'p' })).toBeTruthy();
  expect(screen.queryByText('答复前的结尾。')).toBeNull();
  fireEvent.click(turnButton());
  fireEvent.click(turnButton());
  expect(states()).toEqual(['true', 'true', 'false']);
});

it('shows recovered lookup summaries in sequence when the completed turn is opened', () => {
  const items = [
    record('request', 'user_message', { text: '核对项目来源', inputSeq: 1 }),
    record('reply', 'agent_message', {
      runId: 'run',
      answeringInputSeq: 1,
      timelineAt: '2026-10-01T00:00:05.000Z',
      text: '已完成核对。',
      status: 'succeeded'
    }),
    record('finish', 'notice', {
      runId: 'run',
      answeringInputSeq: 1,
      lastEventType: 'run.settled',
      resultItemId: 'reply',
      status: 'succeeded'
    }),
    ...['第二', '第一'].map((label, index) => {
      const reasoningSummary = `${label}段摘要。\n\n${label}段摘要的结尾。`;
      return record(`lookup-${index}`, 'agent_message', {
        runId: 'run',
        answeringInputSeq: 1,
        timelineAt: `2026-10-01T00:00:0${3 - index}.000Z`,
        reasoningSummary,
        reasoningSummaryLength: reasoningSummary.length,
        outputLength: 0,
        status: 'succeeded'
      });
    })
  ];
  render(<SessionTimeline {...props} state={snapshot(items)} />);
  expect(screen.queryByText('第一段摘要的结尾。')).toBeNull();
  fireEvent.click(turnButton());
  // Each summary waits behind its own row, which the reader opens one at a time.
  const steps = screen.getAllByRole('button', { name: '思考' });
  expect(steps.map((step) => step.textContent)).toEqual(['思考第一段摘要。', '思考第二段摘要。']);
  for (const step of steps) fireEvent.click(step);
  const first = screen.getByText('第一段摘要的结尾。');
  const second = screen.getByText('第二段摘要的结尾。');
  expect(first.compareDocumentPosition(second) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  expect(
    second.compareDocumentPosition(screen.getByText('已完成核对。')) &
      Node.DOCUMENT_POSITION_FOLLOWING
  ).toBeTruthy();
});
