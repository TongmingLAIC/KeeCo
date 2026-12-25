import { expect, it, vi, afterEach } from 'vitest';
import { loadHomeTodos, homeTodos } from './homeDashboardData';
import type { SessionDetail, SessionItemView } from '../session/types';
const api = vi.hoisted(() => ({ list: vi.fn(), detail: vi.fn(), items: vi.fn(), get: vi.fn() }));
vi.mock('../session/sessionApi', () => ({
  listSessions: api.list,
  getSessionDetail: api.detail,
  getSessionItems: api.items
}));
vi.mock('@keeco/shared/api', async (original) => ({
  ...(await original<typeof import('@keeco/shared/api')>()),
  apiGet: api.get
}));
afterEach(() => vi.resetAllMocks());
it('reads the filtered page once without downloading session details or history', async () => {
  api.get.mockResolvedValue({
    sessions: [
      {
        detail: {
          session: { id: 'old-session', title: 'Old', lifecycle: 'open', stopEpoch: 0 },
          role: 'owner',
          inputs: []
        },
        items: [
          {
            itemId: 'question',
            sessionId: 'old-session',
            kind: 'question',
            payload: { status: 'open', question: '需要确认' }
          }
        ]
      }
    ],
    failed: 1,
    nextCursor: 'older'
  });
  const signal = new AbortController().signal;
  const result = await loadHomeTodos('cursor', signal, ['old-session']);
  expect(result.todos.map((todo) => todo.itemId)).toEqual(['question']);
  expect(result.failed).toBe(1);
  expect(result.nextCursor).toBe('older');
  expect(api.get).toHaveBeenCalledExactlyOnceWith('/api/v1/session-attention', {
    signal,
    query: { cursor: 'cursor', sessionIds: 'old-session' }
  });
  expect(api.list).not.toHaveBeenCalled();
  expect(api.detail).not.toHaveBeenCalled();
  expect(api.items).not.toHaveBeenCalled();
});

it('does not turn a failed or canceled attention read into an empty result', async () => {
  api.get.mockRejectedValue(new Error('读取失败'));
  await expect(loadHomeTodos(undefined, new AbortController().signal)).rejects.toThrow('读取失败');
});
it('keeps schedule confirmation tied to the real pending call rather than detecting plans in prose', () => {
  const detail = {
    session: { id: 's', title: '日程安排', lifecycle: 'open' },
    role: 'owner'
  } as SessionDetail;
  const items = [
    {
      itemId: 'call-item',
      sessionId: 's',
      kind: 'call',
      throughCursor: '1',
      payload: {
        tool: 'os.events.create',
        status: 'intended',
        runId: 'run',
        callId: 'call',
        input: {
          title: '产品评审',
          startsAt: '2026-10-30T14:00:00+08:00',
          endsAt: '2026-10-30T15:00:00+08:00',
          text: '下周五评审'
        },
        approval: { status: 'pending', requestDigest: 'sha256:request' }
      }
    }
  ] as SessionItemView[];
  const [todo] = homeTodos(detail, items);
  expect(todo).toMatchObject({
    kind: 'approval',
    approval: { runId: 'run', callId: 'call', requestDigest: 'sha256:request' },
    approvalInput: expect.stringContaining('产品评审')
  });
  items[0]!.payload = {
    ...(items[0]!.payload as object),
    approval: { status: 'approved', requestDigest: 'sha256:request' }
  };
  expect(homeTodos(detail, items)).toEqual([]);
});
it('keeps the pending question group without adding source prompt text or closed questions', () => {
  const detail = {
    session: { id: 's', title: '来源', lifecycle: 'open' },
    role: 'owner',
    inputs: [{ inputSeq: 2, text: '整理完成后，发给相关同事。' }]
  } as SessionDetail;
  const items = ['first', 'second', 'closed'].map((itemId) => ({
    itemId,
    sessionId: 's',
    kind: 'question',
    throughCursor: '1',
    payload: {
      questionId: itemId,
      question: itemId,
      status: itemId === 'closed' ? 'cancelled' : 'open',
      askedByRun: 'run',
      sourceInputSeq: 2
    }
  })) as SessionItemView[];
  const todos = homeTodos(detail, items);
  expect(todos).toHaveLength(2);
  expect(todos[0]?.questions?.map((item) => item.itemId)).toEqual(['first', 'second']);
  expect(todos[0]?.sourceQuote).toBeUndefined();
});

it('reconciles projected approvals with owner receipts and rejects changed request digests', async () => {
  const page = {
    sessions: [
      {
        detail: {
          session: { id: 's', title: '会话', lifecycle: 'open', stopEpoch: 0 },
          role: 'owner',
          inputs: []
        },
        items: ['decided', 'changed', 'active'].map((id) => ({
          itemId: id,
          sessionId: 's',
          kind: 'call',
          throughCursor: '1',
          payload: {
            tool: 'fs.read',
            status: 'intended',
            runId: 'run',
            callId: id,
            approval: { status: 'pending', requestDigest: 'digest' }
          }
        }))
      }
    ],
    failed: 0,
    nextCursor: null
  };
  api.get.mockImplementation(async (path) =>
    path === '/api/v1/session-attention'
      ? page
      : {
          approvals: [
            { callId: 'decided', requestDigest: 'digest', actionable: false },
            { callId: 'changed', requestDigest: 'new-digest', actionable: true },
            { callId: 'active', requestDigest: 'digest', actionable: true }
          ]
        }
  );
  const result = await loadHomeTodos(undefined, new AbortController().signal);
  expect(result.todos.map((todo) => todo.itemId)).toEqual(['active']);
  expect(api.get).toHaveBeenCalledTimes(2);
  expect(api.get).toHaveBeenCalledWith('/api/v1/runs/run/approvals', expect.any(Object));
  api.get.mockImplementation(async (path) => {
    if (path === '/api/v1/session-attention') return page;
    throw new Error('审批状态读取失败');
  });
  const failed = await loadHomeTodos(undefined, new AbortController().signal);
  expect(failed.todos).toEqual([]);
  expect(failed.failed).toBe(1);
});

it('loads pending connection requests from the authorized page without reading session history', async () => {
  const request = {
    id: 'request',
    runId: 'run',
    callId: 'call',
    revision: 1,
    requestDigest: 'digest',
    status: 'pending',
    ready: false,
    expiresAt: '2030-01-01T00:00:00Z',
    selection: null,
    requirement: { operationTitle: '读取仓库', providerTitle: 'GitHub', candidates: [] }
  };
  api.get.mockResolvedValue({
    sessions: [
      {
        detail: { session: { id: 'session', title: 'Source', lifecycle: 'open' }, role: 'owner' },
        items: [],
        connections: [request]
      }
    ],
    failed: 0,
    nextCursor: null
  });
  const result = await loadHomeTodos(undefined, new AbortController().signal);
  expect(result.todos).toEqual([
    expect.objectContaining({ kind: 'connection', sessionId: 'session', connection: request })
  ]);
  expect(api.get).toHaveBeenCalledTimes(1);
  expect(api.items).not.toHaveBeenCalled();
  for (const variant of [
    { ...request, status: 'dismissed' },
    { ...request, expiresAt: '2000-01-01T00:00:00Z' }
  ]) {
    api.get.mockResolvedValue({
      sessions: [
        {
          detail: { session: { id: 'session', title: 'Source', lifecycle: 'open' }, role: 'owner' },
          items: [],
          connections: [variant]
        }
      ],
      failed: 0,
      nextCursor: null
    });
    expect((await loadHomeTodos(undefined, new AbortController().signal)).todos).toEqual([]);
  }
});
