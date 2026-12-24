import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, expect, it } from 'vitest';
import ProcessDisclosure from './ProcessDisclosure';
import type { ProcessEntry, TimelineEntry } from './timelinePresentation';
import type { SessionItemView } from './types';
afterEach(() => {
  cleanup();
  sessionStorage.clear();
});
const item = (id: string, status: string, extra = {}): SessionItemView => ({
  itemId: id,
  sessionId: 'session',
  kind: 'call',
  parentItemId: null,
  revision: 1,
  throughCursor: '1',
  audience: 'members',
  payload: { tool: 'exec_command', status, runId: 'current', ...extra }
});
const processOf = (items: SessionItemView[]): ProcessEntry => ({
  kind: 'process',
  key: 'turn',
  entries: items.filter((entry) => !entry.parentItemId).map((item) => ({ kind: 'item', item })),
  settled: false,
  running: true,
  attention: false
});
const renderEntry = (entry: TimelineEntry) =>
  entry.kind === 'item' ? <p key={entry.item.itemId}>{entry.item.itemId}</p> : null;
it('keeps steps in order after completion and restores expanded details when reopened', () => {
  const items = [item('普通步骤', 'succeeded'), item('后续步骤', 'succeeded')];
  const process = processOf(items);
  const answer = {
    kind: 'item' as const,
    item: { ...item('最终答复', 'succeeded'), kind: 'agent_message' as const }
  };
  const props = { items, answer, renderEntry };
  const view = render(<ProcessDisclosure {...props} process={process} />);
  const group = screen.getByRole('button', { name: /操作组/ });
  expect(group.getAttribute('aria-expanded')).toBe('false');
  fireEvent.click(group);
  const seat = screen.getByText('普通步骤');
  expect(seat.closest('[hidden]')).toBeNull();
  expect(screen.getByText('后续步骤').closest('[hidden]')).toBeNull();
  fireEvent.click(screen.getByRole('button', { name: /操作组/ }));
  expect(seat.closest('[hidden]')).not.toBeNull();
  expect(screen.queryByRole('button', { name: /处理过程：/ })).toBeNull();
  const completed = {
    ...process,
    settled: true,
    running: false,
    outcome: 'succeeded',
    duration: '2 秒'
  };
  view.rerender(<ProcessDisclosure {...props} process={completed} />);
  const turn = screen.getByRole('button', { name: '用时 2 秒' });
  expect(turn.getAttribute('aria-expanded')).toBe('false');
  expect(seat.closest('[hidden]')).not.toBeNull();
  expect(screen.queryByRole('button', { name: /操作组/ })).toBeNull();
  fireEvent.click(turn);
  fireEvent.click(screen.getByRole('button', { name: /操作组/ }));
  expect(seat.closest('[hidden]')).toBeNull();
  fireEvent.click(turn);
  expect(screen.getByText('最终答复').closest('[hidden]')).toBeNull();
  view.unmount();
  const reopened = render(<ProcessDisclosure {...props} process={completed} />);
  expect(screen.getByRole('button', { name: '用时 2 秒' }).getAttribute('aria-expanded')).toBe(
    'false'
  );
  fireEvent.click(screen.getByRole('button', { name: '用时 2 秒' }));
  expect(screen.getByRole('button', { name: /操作组/ }).getAttribute('aria-expanded')).toBe('true');
  reopened.unmount();
  render(<ProcessDisclosure {...props} process={completed} />);
  expect(screen.getByText('普通步骤').closest('[hidden]')).toBeNull();
  expect(screen.getAllByText('最终答复')).toHaveLength(1);
});
it('shows a group holding a single call as that call instead of a counted header', () => {
  const items = [item('唯一一步', 'succeeded')];
  const { unmount } = render(
    <ProcessDisclosure process={processOf(items)} items={items} renderEntry={renderEntry} />
  );
  expect(screen.queryByRole('button', { name: /操作组/ })).toBeNull();
  expect(screen.getByText('唯一一步').closest('[hidden]')).toBeNull();
  // Once the turn folds, the row follows the turn rather than a disclosure of its own.
  unmount();
  render(
    <ProcessDisclosure
      process={{
        ...processOf(items),
        settled: true,
        running: false,
        outcome: 'succeeded',
        duration: '2 秒'
      }}
      items={items}
      answer={{
        kind: 'item',
        item: { ...item('最终答复', 'succeeded'), kind: 'agent_message' }
      }}
      renderEntry={renderEntry}
    />
  );
  expect(screen.getByText('唯一一步').closest('[hidden]')).not.toBeNull();
  expect(screen.queryByRole('button', { name: /操作组/ })).toBeNull();
  fireEvent.click(screen.getByRole('button', { name: '用时 2 秒' }));
  expect(screen.getByText('唯一一步').closest('[hidden]')).toBeNull();
});
it('retains a recovered failure at its original position when the completed process is reopened', () => {
  const items = [item('已完成步骤', 'succeeded'), item('失败步骤', 'failed')];
  render(
    <ProcessDisclosure
      process={{ ...processOf(items), settled: true, running: false, outcome: 'succeeded' }}
      items={items}
      renderEntry={renderEntry}
    />
  );
  const group = screen.getByRole('button', { name: /操作组/ });
  expect(group.getAttribute('aria-expanded')).toBe('false');
  fireEvent.click(group);
  expect(screen.getByText('失败步骤').closest('[hidden]')).toBeNull();
  expect(screen.getByText('已完成步骤').closest('[hidden]')).toBeNull();
  expect(screen.queryByText(/次调用异常/)).toBeNull();
  fireEvent.click(screen.getByRole('button', { name: /操作组/ }));
  expect(screen.getByText('失败步骤').closest('[hidden]')).not.toBeNull();
  fireEvent.click(screen.getByRole('button', { name: /操作组/ }));
  expect(screen.getAllByText('失败步骤')).toHaveLength(1);
  expect(screen.getByText('已完成步骤')).toBeTruthy();
  expect(
    screen.getByText('已完成步骤').compareDocumentPosition(screen.getByText('失败步骤')) &
      Node.DOCUMENT_POSITION_FOLLOWING
  ).toBeTruthy();
});
it('keeps live approval and its context visible until the turn settles', () => {
  const items = [
    item('普通步骤', 'succeeded'),
    item('需要批准', 'running', { approval: { status: 'pending' } })
  ];
  render(
    <ProcessDisclosure
      process={{ ...processOf(items), attention: true }}
      items={items}
      renderEntry={renderEntry}
    />
  );
  expect(screen.getByText('需要批准')).toBeTruthy();
  expect(screen.getByText('普通步骤')).toBeTruthy();
  expect(screen.queryByRole('button', { name: /处理过程：/ })).toBeNull();
});
it('folds completed tools with approval receipts and the completed plan', () => {
  const items: SessionItemView[] = [
    item('批准后完成的工具', 'succeeded', { approval: { status: 'approved' } }),
    item('随后完成的工具', 'succeeded'),
    { ...item('已完成计划', 'succeeded'), kind: 'plan' },
    { ...item('公开进展回复', 'succeeded'), kind: 'agent_message' }
  ];
  render(
    <ProcessDisclosure
      process={{ ...processOf(items), settled: true, running: false, outcome: 'succeeded' }}
      items={items}
      renderEntry={renderEntry}
    />
  );
  const group = screen.getByRole('button', { name: /操作组/ });
  expect(group.getAttribute('aria-expanded')).toBe('false');
  fireEvent.click(group);
  expect(screen.getByText('批准后完成的工具').closest('[hidden]')).toBeNull();
  expect(screen.getByText('随后完成的工具').closest('[hidden]')).toBeNull();
  fireEvent.click(group);
  expect(screen.getByText('批准后完成的工具').closest('[hidden]')).not.toBeNull();
  expect(screen.getByText('随后完成的工具').closest('[hidden]')).not.toBeNull();
  expect(screen.getByText('已完成计划').closest('[hidden]')).toBeNull();
  expect(screen.getByText('公开进展回复')).toBeTruthy();
  fireEvent.click(screen.getByRole('button', { name: /操作组/ }));
  expect(screen.getByText('批准后完成的工具').closest('[hidden]')).toBeNull();
  expect(screen.getByText('已完成计划')).toBeTruthy();
});
it('retains earlier failures and descendants needing attention on a folded continuation', () => {
  const root = item('委派步骤', 'running');
  const items = [
    item('旧失败', 'failed', { runId: 'old' }),
    root,
    { ...item('子步骤失败', 'failed'), parentItemId: root.itemId }
  ];
  render(
    <ProcessDisclosure
      process={{ ...processOf(items), currentRunId: 'current' }}
      background
      items={items}
      renderEntry={renderEntry}
    />
  );
  expect(screen.getByText('旧失败')).toBeTruthy();
  expect(screen.getByText('委派步骤')).toBeTruthy();
});
it('preserves execution failure alongside an observation gap', () => {
  const items = [item('失败原因', 'failed')];
  render(
    <ProcessDisclosure
      process={{
        ...processOf(items),
        running: false,
        settled: true,
        outcome: 'failed',
        observation: 'partial'
      }}
      items={items}
      renderEntry={renderEntry}
    />
  );
  expect(screen.getByText('执行遇到问题 · 已同步部分记录')).toBeTruthy();
  expect(screen.getByText('失败原因')).toBeTruthy();
});

it('does not announce completion while a settled run awaits the user in the same turn', () => {
  const question: SessionItemView = { ...item('待回答的问题', 'waiting'), kind: 'question' };
  const items = [item('前序工具', 'succeeded'), question];
  render(
    <ProcessDisclosure
      process={{
        ...processOf(items),
        settled: true,
        running: true,
        attention: true,
        outcome: 'succeeded',
        duration: '2 秒'
      }}
      items={items}
      renderEntry={renderEntry}
    />
  );
  expect(screen.queryByRole('button', { name: '用时 2 秒' })).toBeNull();
  expect(screen.getByText('待回答的问题').closest('[hidden]')).toBeNull();
  // The lone call is already its own row; nothing is folded behind a group header.
  expect(screen.getByText('前序工具').closest('[hidden]')).toBeNull();
  expect(screen.queryByRole('button', { name: /操作组/ })).toBeNull();
});

it('keeps a nested pending approval outside collapsed process groups', () => {
  const root = item('执行包含待审批子操作', 'running');
  const child = {
    ...item('待审批子操作', 'intended', { approval: { status: 'pending' } }),
    parentItemId: root.itemId
  };
  const items = [root, child];
  render(<ProcessDisclosure process={processOf(items)} items={items} renderEntry={renderEntry} />);
  expect(screen.getByText('执行包含待审批子操作').closest('[hidden]')).toBeNull();
});

it('does not offer an empty process disclosure for a plain completed reply', () => {
  const reply: SessionItemView = { ...item('公开回复', 'succeeded'), kind: 'agent_message' };
  render(
    <ProcessDisclosure
      process={{
        ...processOf([]),
        settled: true,
        running: false,
        outcome: 'succeeded',
        duration: '2 秒'
      }}
      answer={{ kind: 'item', item: reply }}
      items={[reply]}
      renderEntry={renderEntry}
    />
  );
  expect((screen.getByRole('button', { name: '用时 2 秒' }) as HTMLButtonElement).disabled).toBe(
    true
  );
  expect(screen.getByText('公开回复').closest('[hidden]')).toBeNull();
});

it('leaves a pending nested approval actionable while other completed work is folded', () => {
  const root = item('有待处理的子操作', 'succeeded');
  const child = {
    ...item('待审批', 'intended', { approval: { status: 'pending' } }),
    parentItemId: root.itemId
  };
  const items = [item('已经完成的操作', 'succeeded'), root, child];
  const answer = {
    kind: 'item' as const,
    item: { ...item('已保存的正文', 'succeeded'), kind: 'agent_message' as const }
  };
  render(
    <ProcessDisclosure
      process={{ ...processOf(items), settled: true, running: false, outcome: 'succeeded' }}
      items={items}
      answer={answer}
      renderEntry={renderEntry}
    />
  );
  expect(screen.getByText('已经完成的操作').closest('[hidden]')).not.toBeNull();
  expect(screen.getByText('有待处理的子操作').closest('[hidden]')).toBeNull();
  expect(screen.getByText('已保存的正文').closest('[hidden]')).toBeNull();
});
