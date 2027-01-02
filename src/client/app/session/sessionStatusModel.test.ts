import { describe, expect, it } from 'vitest';
import { activityState, activityStatus, planStatus, taskRows } from './sessionStatusModel';
import type { MemberActivityRow } from './CollaborationActivity';
import type { SessionItemView } from './types';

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
const checklist = (
  itemId: string,
  runId: string,
  steps: [string, string][],
  extra: Record<string, unknown> = {}
) =>
  item(itemId, 'plan', {
    runId,
    steps: steps.map(([text, status]) => ({ text, status })),
    ...extra
  });
const settled = (runId: string) =>
  item(`end:${runId}`, 'notice', { runId, lastEventType: 'run.settled', status: 'succeeded' });

describe('planStatus', () => {
  it('summarizes only a checklist with steps; goals have their own pane', () => {
    expect(planStatus([])).toBeNull();
    expect(
      planStatus([
        item('goal', 'plan', { goalId: 'goal', objective: '写书', status: 'active' }),
        item('u', 'user_message', { text: '开始' })
      ])
    ).toBeNull();
  });
  it('follows the running request: in progress, then between steps', () => {
    const items = [
      checklist('plan:a', 'a', [
        ['读取目录', 'completed'],
        ['整理材料', 'in_progress'],
        ['提交', 'pending']
      ])
    ];
    expect(planStatus(items, 'a')).toMatchObject({
      itemId: 'plan:a',
      done: 1,
      total: 3,
      state: 'running',
      live: true
    });
    expect(
      planStatus(
        [
          checklist('plan:a', 'a', [
            ['读取目录', 'completed'],
            ['提交', 'pending']
          ])
        ],
        'a'
      )
    ).toMatchObject({ state: 'pending', live: true });
  });
  it('does not lend an earlier checklist to a new request that has none', () => {
    const earlier = checklist('plan:a', 'a', [
      ['读取目录', 'completed'],
      ['提交', 'completed']
    ]);
    expect(planStatus([earlier], 'b')).toBeNull();
    expect(
      planStatus([earlier, checklist('plan:b', 'b', [['新任务', 'in_progress']])], 'b')
    ).toMatchObject({ itemId: 'plan:b', state: 'running' });
  });
  it('reads a working run from the item status when the live run is not known', () => {
    const working = [
      checklist('plan:a', 'a', [['读取目录', 'in_progress']]),
      item('call', 'call', { runId: 'a', tool: 'web.search', status: 'running' })
    ];
    expect(planStatus(working)).toMatchObject({ itemId: 'plan:a', state: 'running', live: true });
    // An earlier request's checklist does not count as working.
    expect(
      planStatus([checklist('plan:old', 'old', [['读取目录', 'in_progress']]), ...working], 'a')
    ).toMatchObject({ itemId: 'plan:a' });
  });
  it('does not call a stopped run working because its checklist has steps left', () => {
    // The host reads a checklist's process as "running" until every step is completed.
    const unfinished = {
      ...checklist('plan:a', 'a', [
        ['读取目录', 'completed'],
        ['提交', 'in_progress']
      ]),
      process: { status: 'running' }
    } as SessionItemView;
    expect(planStatus([unfinished, settled('a')], 'a')).toMatchObject({
      live: false,
      state: 'incomplete'
    });
    expect(planStatus([unfinished, settled('a')])).toMatchObject({
      state: 'incomplete',
      live: false
    });
    // A call left open by the same stopped run does not revive it either.
    expect(
      planStatus([
        unfinished,
        item('call', 'call', { runId: 'a', tool: 'web.search', status: 'running' }),
        item('end:a', 'notice', { runId: 'a', lastEventType: 'run.settled', status: 'failed' })
      ])
    ).toMatchObject({ state: 'incomplete', live: false });
  });
  it('keeps the last request’s checklist as its summary once nothing runs', () => {
    const finished = checklist(
      'plan:a',
      'a',
      [
        ['读取目录', 'completed'],
        ['提交', 'completed']
      ],
      { text: '整理目录并提交' }
    );
    expect(planStatus([finished], 'a')).toMatchObject({
      state: 'completed',
      live: true,
      done: 2,
      total: 2
    });
    expect(planStatus([finished, settled('a')])).toMatchObject({
      state: 'completed',
      done: 2,
      total: 2,
      live: false,
      objective: '整理目录并提交'
    });
    const stopped = [
      checklist('plan:b', 'b', [
        ['读取目录', 'completed'],
        ['提交', 'in_progress']
      ]),
      item('end:b', 'notice', { runId: 'b', lastEventType: 'run.settled', status: 'canceled' })
    ];
    expect(planStatus(stopped)).toMatchObject({ state: 'incomplete', done: 1, total: 2 });
  });
  it('drops the summary when the last request planned nothing', () => {
    const later = [
      item('reply', 'agent_message', { runId: 'b', text: '好的' }),
      item('end:b', 'notice', { runId: 'b', lastEventType: 'run.settled', status: 'succeeded' })
    ];
    expect(
      planStatus([checklist('plan:a', 'a', [['读取目录', 'completed']]), settled('a'), ...later])
    ).toBeNull();
  });
});

const member = (key: string, status: string, times: Partial<MemberActivityRow> = {}) =>
  ({
    key,
    name: key,
    source: '',
    task: `任务 ${key}`,
    status,
    ...times
  }) as MemberActivityRow;

describe('activityStatus', () => {
  it('names what needs attention first and counts the members in that state', () => {
    expect(activityStatus([])).toBeNull();
    expect(
      activityStatus([member('a', 'running'), member('b', 'settled'), member('c', 'dispatched')])
    ).toMatchObject({ state: 'running', count: 2 });
    expect(activityStatus([member('a', 'failed'), member('b', 'settled')])).toMatchObject({
      state: 'failed',
      count: 1
    });
    expect(activityStatus([member('a', 'waiting_question'), member('b', 'settled')])).toMatchObject(
      { state: 'waiting', count: 1 }
    );
    expect(activityStatus([member('a', 'canceled'), member('b', 'cancelled')])).toMatchObject({
      state: 'stopped',
      count: 2
    });
    // A stopped member beside a finished one does not turn the work into "stopped".
    expect(activityStatus([member('a', 'settled'), member('b', 'canceled')])).toMatchObject({
      state: 'completed',
      count: 2
    });
  });
  it('stacks the working faces first, then the most recent', () => {
    const faces = activityStatus([
      member('old', 'settled', { startedAt: 100, endedAt: 200 }),
      member('work', 'running', { startedAt: 500 }),
      member('new', 'settled', { startedAt: 300, endedAt: 900 }),
      member('late', 'running', { startedAt: 600 }),
      member('mid', 'failed', { startedAt: 300, endedAt: 700 })
    ])?.faces;
    expect(faces?.map((face) => face.key)).toEqual(['late', 'work', 'new']);
  });
  it('maps every recorded delegation state', () => {
    expect(activityState('pending')).toBe('running');
    expect(activityState('awaiting_resolution')).toBe('waiting');
    expect(activityState('invalid')).toBe('failed');
    expect(activityState('succeeded')).toBe('completed');
    expect(activityState('unknown')).toBeUndefined();
  });
  it('counts delegations without an agent member as work that has no face', () => {
    const rows = taskRows([
      { id: 'join', title: '汇总结果', state: 'waiting_question', waits: [] },
      { id: 'check', title: '核对结果', state: 'settled', waits: [], resultValid: false }
    ]);
    expect(rows.map((row) => [row.name, row.task, row.status])).toEqual([
      ['', '汇总结果', 'waiting_question'],
      ['', '核对结果', 'invalid']
    ]);
    const status = activityStatus(rows)!;
    // A failed result outranks the one still waiting, as it does for members.
    expect(status).toMatchObject({ state: 'failed', count: 1 });
    expect(status.faces).toEqual([]);
  });
});
