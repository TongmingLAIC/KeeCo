import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { SessionStatusRow } from './SessionStatusRow';
import { memberActivityRows, type MemberActivityRow } from './CollaborationActivity';
import { sessionAgentMembers } from './memberConversation';
import { initialSessionViewState } from './sessionReducer';
import { planStatus, type PlanStatus } from './sessionStatusModel';
import type { CollaborationTask } from './collaborationTasks';
import type { SessionItemView } from './types';

afterEach(cleanup);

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
  throughCursor: 'c',
  audience: 'members',
  payload
});
const delegation = (id: string, state: string, extra: Record<string, unknown> = {}) =>
  item(`delegation:${id}`, 'call', {
    lastEventType: 'delegation.updated',
    delegationId: id,
    parentRunId: 'root',
    participantKind: 'agent',
    title: `任务 ${id}`,
    delegationState: state,
    ...extra
  });
const at = (second: number) => new Date(second * 1000).toISOString();
const roster = (...rows: SessionItemView[]) =>
  memberActivityRows(sessionAgentMembers(rows), initialSessionViewState);
const checklist = (
  steps: [string, string][],
  extra: Record<string, unknown> = {},
  liveRunId?: string
): PlanStatus | null =>
  planStatus(
    [
      item('plan:a', 'plan', {
        runId: 'a',
        steps: steps.map(([text, status]) => ({ text, status })),
        ...extra
      })
    ],
    liveRunId
  );

function mount({
  plan = null,
  members = [],
  tasks,
  taskCount = tasks?.length ?? 0,
  onLoadOlder
}: {
  plan?: PlanStatus | null;
  members?: readonly MemberActivityRow[];
  tasks?: readonly CollaborationTask[];
  taskCount?: number;
  onLoadOlder?: () => void;
} = {}) {
  const onOpenMember = vi.fn();
  const onOpenTasks = vi.fn();
  const view = render(
    <SessionStatusRow
      plan={plan}
      members={members}
      tasks={tasks}
      taskCount={taskCount}
      onOpenMember={onOpenMember}
      onOpenTasks={onOpenTasks}
      onLoadOlder={onLoadOlder}
    />
  );
  return { ...view, onOpenMember, onOpenTasks };
}

const collaborators = () =>
  roster(
    delegation('manager', 'dispatched', {
      childRunId: 'review',
      memberRole: '审阅员',
      createdAt: at(10),
      participation: { kind: 'assigned', actorType: 'human', actorId: '采购负责人' }
    }),
    delegation('done', 'settled', {
      childRunId: 'child',
      memberRole: '核算员',
      createdAt: at(5),
      updatedAt: at(75),
      participation: { kind: 'self' }
    }),
    delegation('legacy', 'failed', { memberRole: '资料员', createdAt: at(1) }),
    // A graph participant is recorded as a delegation but is not an agent.
    delegation('graph', 'failed', { participantKind: 'graph' })
  );

describe('SessionStatusRow', () => {
  it('takes no place without a checklist or members', () => {
    const view = mount();
    expect(view.container.childElementCount).toBe(0);
  });
  it('summarizes the running checklist and lists every step in order', async () => {
    mount({
      plan: checklist(
        [
          ['查资料', 'completed'],
          ['排行程', 'in_progress'],
          ['写页面', 'pending']
        ],
        { text: '做出行程页' },
        'a'
      )!
    });
    const capsule = screen.getByRole('button', { name: '计划 · 进行中 · 1/3' });
    expect(capsule.getAttribute('aria-expanded')).toBe('false');
    expect(screen.queryByRole('dialog')).toBeNull();
    fireEvent.click(capsule);
    const dialog = await screen.findByRole('dialog', { name: '计划' });
    expect(dialog.textContent).toContain('做出行程页');
    expect(
      within(dialog)
        .getAllByRole('listitem')
        .map((step) => step.textContent)
    ).toEqual(['已完成查资料', '进行中排行程', '待处理写页面']);
    expect(dialog.querySelector('li[data-status="in_progress"] .sess-spinner')).toBeTruthy();
    expect(capsule.getAttribute('aria-expanded')).toBe('true');
  });
  it('keeps a finished checklist without a working mark', async () => {
    const finished = checklist(
      [
        ['查资料', 'completed'],
        ['写页面', 'completed']
      ],
      {},
      'a'
    )!;
    mount({ plan: { ...finished, live: false, state: 'completed', done: 2 } });
    const capsule = screen.getByRole('button', { name: '计划 · 已完成 · 2/2' });
    fireEvent.keyDown(capsule, { key: 'Enter' });
    const dialog = await screen.findByRole('dialog', { name: '计划' });
    expect(dialog.querySelector('.sess-spinner')).toBeNull();
    fireEvent.keyDown(within(dialog).getAllByRole('listitem')[0]!, { key: 'Escape' });
    // The motion that removes the detail never finishes outside a browser; the
    // capsule's expanded state is what assistive technology reads.
    expect(capsule.getAttribute('aria-expanded')).toBe('false');
    expect(document.activeElement).toBe(capsule);
  });
  it('names the state of the collaboration and opens a member conversation', async () => {
    const { onOpenMember } = mount({ members: collaborators() });
    // The graph participant is not an agent; the three agents are counted once each.
    const capsule = screen.getByRole('button', { name: '协作活动 · 运行中 · 1' });
    fireEvent.click(capsule);
    const dialog = await screen.findByRole('dialog', { name: '协作活动' });
    const manager = within(dialog).getByRole('button', { name: '查看审阅员的会话' });
    expect(manager.title).toBe('审阅员 · 由采购负责人分配');
    const done = within(dialog).getByRole('button', { name: '查看核算员的会话' });
    // A finished assignment shows how long it took; a working one keeps counting.
    expect(done.textContent).toContain('核算员 · 已完成 · 1 分 10 秒');
    expect(within(dialog).getByRole('button', { name: '查看资料员的会话' }).textContent).toContain(
      '资料员 · 失败'
    );
    expect(within(dialog).queryByRole('button', { name: /graph/ })).toBeNull();
    fireEvent.click(manager);
    expect(onOpenMember).toHaveBeenCalledWith('delegation:manager', '审阅员');
    expect(capsule.getAttribute('aria-expanded')).toBe('false');
  });
  it('opens from the keyboard, moves focus in and returns it', async () => {
    const onLoadOlder = vi.fn();
    mount({ members: collaborators(), onLoadOlder });
    const capsule = screen.getByRole('button', { name: '协作活动 · 运行中 · 1' });
    fireEvent.keyDown(capsule, { key: 'ArrowDown' });
    const dialog = await screen.findByRole('dialog', { name: '协作活动' });
    const first = within(dialog).getByRole('button', { name: '查看资料员的会话' });
    await waitFor(() => expect(document.activeElement).toBe(first));
    fireEvent.click(within(dialog).getByRole('button', { name: '加载更早记录' }));
    expect(onLoadOlder).toHaveBeenCalledOnce();
    fireEvent.keyDown(first, { key: 'Escape' });
    expect(capsule.getAttribute('aria-expanded')).toBe('false');
    expect(document.activeElement).toBe(capsule);
  });
  it('opens one detail at a time', async () => {
    mount({ plan: checklist([['查资料', 'in_progress']], {}, 'a')!, members: collaborators() });
    const plan = screen.getByRole('button', { name: '计划 · 进行中 · 0/1' });
    const activity = screen.getByRole('button', { name: '协作活动 · 运行中 · 1' });
    fireEvent.click(plan);
    await screen.findByRole('dialog', { name: '计划' });
    fireEvent.click(activity);
    await screen.findByRole('dialog', { name: '协作活动' });
    expect(plan.getAttribute('aria-expanded')).toBe('false');
    expect(activity.getAttribute('aria-expanded')).toBe('true');
  });
  it('leads to every task with its prerequisites', async () => {
    const { onOpenTasks } = mount({
      members: collaborators(),
      tasks: [
        { id: 'prepare', title: '准备材料', state: 'settled', waits: [] },
        { id: 'publish', title: '发布结果', state: 'waiting_question', waits: ['prepare'] }
      ]
    });
    fireEvent.click(screen.getByRole('button', { name: '协作活动 · 运行中 · 1' }));
    const dialog = await screen.findByRole('dialog', { name: '协作活动' });
    // A delegation without an agent member reports its state and opens nothing.
    expect(dialog.textContent).toContain('发布结果等待答复');
    expect(within(dialog).queryByRole('button', { name: /发布结果/ })).toBeNull();
    const more = within(dialog).getByRole('button', { name: /协作任务/ });
    expect(more.textContent).toContain('2');
    fireEvent.click(more);
    expect(onOpenTasks).toHaveBeenCalledOnce();
    expect(
      screen.getByRole('button', { name: '协作活动 · 运行中 · 1' }).getAttribute('aria-expanded')
    ).toBe('false');
  });
  it('keeps sessions whose delegations have no agent member reachable', async () => {
    mount({ tasks: [{ id: 'join', title: '汇总结果', state: 'waiting_question', waits: [] }] });
    const capsule = screen.getByRole('button', { name: '协作活动 · 待处理 · 1' });
    expect(within(capsule).queryByText('汇总结果')).toBeNull();
    fireEvent.click(capsule);
    const dialog = await screen.findByRole('dialog', { name: '协作活动' });
    expect(dialog.textContent).toContain('汇总结果等待答复');
    expect(within(dialog).queryByRole('button', { name: /查看.*的会话/ })).toBeNull();
    expect(within(dialog).getByRole('button', { name: /协作任务/ }).textContent).toContain('1');
  });
  it('leads from members alone to every delegation with its prerequisites', async () => {
    const { onOpenTasks } = mount({ members: collaborators(), taskCount: 3 });
    fireEvent.click(screen.getByRole('button', { name: '协作活动 · 运行中 · 1' }));
    const dialog = await screen.findByRole('dialog', { name: '协作活动' });
    // Members are listed as conversations; the task tab still counts their delegations.
    expect(within(dialog).getAllByRole('button', { name: /^查看.*的会话$/ })).toHaveLength(3);
    const more = within(dialog).getByRole('button', { name: /协作任务/ });
    expect(more.textContent).toContain('3');
    fireEvent.click(more);
    expect(onOpenTasks).toHaveBeenCalledOnce();
  });
  it('lists members as finished when none needs attention', () => {
    mount({
      members: roster(
        delegation('a', 'settled', { childRunId: 'child', memberRole: '库存员' }),
        delegation('b', 'canceled')
      )
    });
    expect(screen.getByRole('button', { name: '协作活动 · 已完成 · 2' })).toBeTruthy();
  });
});
