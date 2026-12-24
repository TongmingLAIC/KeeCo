import { act, cleanup, renderHook, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { SessionDetail, SessionItemView } from './types';
import { ApiError } from '@keeco/shared/api';

const mocks = vi.hoisted(() => ({
  detail: vi.fn(),
  items: vi.fn(),
  origin: vi.fn(),
  stream: vi.fn(),
  navigate: vi.fn(),
  location: { pathname: '/session', search: '' },
  user: { id: 'owner', tenantId: 'tenant' } as { id: string; tenantId: string } | null
}));
vi.mock('@keeco/shared/auth', () => ({
  useAuth: () => ({ user: mocks.user })
}));
vi.mock('react-router-dom', () => ({
  useNavigate: () => mocks.navigate,
  useLocation: () => mocks.location
}));
vi.mock('./sessionApi', () => ({
  getSessionDetail: mocks.detail,
  getSessionItems: mocks.items,
  getSessionForkOrigin: mocks.origin,
  createEmptySession: vi.fn(),
  streamSessionEvents: mocks.stream,
  archiveSession: vi.fn(),
  renameSession: vi.fn(),
  sessionControl: vi.fn()
}));
vi.mock('./submission', () => ({
  sendSessionInput: vi.fn(),
  presentSessionSubmissionError: () => '发送失败',
  AcceptedSessionSubmissionError: class extends Error {}
}));
import { useSessionView } from './useSessionView';
import { previewText, previewPhase } from './sessionReducer';
import type { SessionStreamEnvelope } from './types';
import {
  loadSessionCapabilities,
  loadSessionSkillSelections,
  saveSessionCapabilities,
  saveSessionSkillSelections
} from './sessionDraft';

const detail = (policyRevision = 1): SessionDetail => ({
  session: {
    id: 's1',
    title: 'session',
    lifecycle: 'open',
    revision: 0,
    controlRevision: 0,
    policyRevision,
    stopEpoch: 0,
    mainRunId: null,
    createdAt: '',
    updatedAt: ''
  },
  role: 'owner',
  liveRun: null,
  inputs: [],
  eventHead: 100
});
const item = (id: string, seq: number, revision = 1): SessionItemView => ({
  itemId: id,
  sessionId: 's1',
  kind: 'user_message',
  parentItemId: null,
  revision,
  throughCursor: String(seq),
  audience: 'members',
  payload: { text: id }
});
beforeEach(() => {
  localStorage.clear();
  mocks.user = { id: 'owner', tenantId: 'tenant' };
  mocks.location.pathname = '/session';
  mocks.location.search = '';
  mocks.detail.mockResolvedValue(detail());
  mocks.stream.mockImplementation(() => new Promise(() => {}));
});
afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  vi.useRealTimers();
  vi.resetAllMocks();
});

describe('bounded Session history loading', () => {
  it('binds the draft website to its project session before admitting the first plugin call', async () => {
    const { createEmptySession } = await import('./sessionApi');
    const { sendSessionInput } = await import('./submission');
    const { interactionsApi } = await import('@keeco/shared/api/interactions');
    mocks.location.search = '?project=test-project';
    vi.mocked(createEmptySession).mockResolvedValue({ sessionId: 'new-session' });
    const associate = vi
      .spyOn(interactionsApi, 'associateSession')
      .mockRejectedValueOnce(new Error('offline'))
      .mockResolvedValue({ associated: true });
    vi.mocked(sendSessionInput).mockResolvedValue({
      sessionId: 'new-session',
      status: 'accepted',
      disposition: 'scheduled',
      inputId: 'input',
      inputSeq: 1,
      commandReceiptId: 'receipt',
      eventCursor: '1'
    });
    const { result } = renderHook(() => useSessionView(null));
    const input = { text: '@网站 查询', attachments: [], websiteResourceIds: ['site-tab'] };
    await act(async () => {
      expect((await result.current.submit(input)).ok).toBe(false);
    });
    expect(sendSessionInput).not.toHaveBeenCalled();
    await act(async () => {
      expect((await result.current.submit(input)).ok).toBe(true);
    });
    expect(createEmptySession).toHaveBeenLastCalledWith({
      commandKey: 'plugin-website:site-tab',
      title: '新会话',
      projectId: 'test-project'
    });
    expect(associate).toHaveBeenCalledWith('site-tab', 'new-session');
    expect(sendSessionInput).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({ sessionId: 'new-session' })
    );
  });
  it.each(['stop', 'withdraw'] as const)(
    'keeps %s conflicts visible and uses only the returned control revision on the next gesture',
    async (action) => {
      const { sessionControl } = await import('./sessionApi');
      mocks.items.mockResolvedValue({ items: [], through: 100, hasMore: false, policyRevision: 1 });
      const { result } = renderHook(() => useSessionView('s1'));
      await waitFor(() => expect(result.current.state.status).toBe('ready'));
      mocks.detail.mockRejectedValue(new ApiError(403, 'forbidden'));
      await act(async () => {
        await result.current.refresh();
      });
      vi.mocked(sessionControl)
        .mockRejectedValueOnce(
          new ApiError(409, '控制状态已变化，请重试。', {
            error: { code: 'control_revision_conflict', controlRevision: 7 }
          })
        )
        .mockResolvedValueOnce({
          ok: true,
          outcome: action === 'stop' ? 'stopped' : 'withdrawn',
          controlRevision: 8
        });
      const gesture = () =>
        action === 'stop' ? result.current.stop() : result.current.withdraw('own-input');
      await act(async () => {
        if (action === 'stop') await gesture();
        else await expect(gesture()).rejects.toThrow('控制状态已变化');
      });
      expect(sessionControl).toHaveBeenCalledTimes(1);
      expect(result.current.state.session).toBeNull();
      if (action === 'stop') expect(result.current.controlError).toBeTruthy();
      await act(async () => {
        await gesture();
      });
      expect(sessionControl).toHaveBeenNthCalledWith(
        2,
        's1',
        expect.objectContaining({
          expectedControlRevision: 7,
          action: action === 'stop' ? 'stop' : 'cancel_queued',
          ...(action === 'stop' ? { scope: 'run' } : { inputId: 'own-input' })
        })
      );
      expect(result.current.state.connection).toBe('revoked');
    }
  );

  it('clears loaded content on denial, ignores late hydration, and restores only a new authorized snapshot', async () => {
    mocks.items.mockResolvedValue({
      items: [item('private', 100)],
      through: 100,
      hasMore: false,
      policyRevision: 1
    });
    const { result } = renderHook(() => useSessionView('s1'));
    await waitFor(() => expect(result.current.state.items.private).toBeTruthy());
    const handlers = mocks.stream.mock.calls[0][2];
    act(() =>
      handlers.onEnvelope({
        kind: 'preview',
        frame: {
          sessionId: 's1',
          runId: 'r1',
          itemId: 'preview',
          attemptId: 'a1',
          streamEpoch: 'e1',
          chunkIndex: 0,
          delta: 'private preview'
        }
      })
    );
    expect(result.current.state.previews.preview).toBeTruthy();
    let finish!: (value: unknown) => void;
    mocks.items.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          finish = resolve;
        })
    );
    let pending!: Promise<void>;
    act(() => {
      pending = result.current.refresh();
    });
    await waitFor(() => expect(mocks.items).toHaveBeenCalledTimes(2));
    act(() => handlers.onServerError('SESSION_REVOKED'));
    expect(result.current.state.session).toBeNull();
    expect(result.current.state.inputs).toEqual([]);
    expect(result.current.state.liveRun).toBeNull();
    expect(result.current.state.items).toEqual({});
    expect(result.current.state.previews).toEqual({});
    await act(async () => {
      finish({ items: [item('late', 101)], through: 101, hasMore: false, policyRevision: 1 });
      await pending;
      handlers.onEnvelope({ kind: 'heartbeat' });
    });
    expect(result.current.state.connection).toBe('revoked');
    expect(result.current.state.items).toEqual({});
    mocks.items.mockResolvedValue({
      items: [item('fresh', 102)],
      through: 102,
      hasMore: false,
      policyRevision: 1
    });
    await act(async () => {
      await result.current.reconnect();
    });
    expect(result.current.state.connection).toBe('live');
    expect(Object.keys(result.current.state.items)).toEqual(['fresh']);
    // An old subscription cannot inject facts into the new grant.
    act(() => handlers.onServerError('SESSION_REVOKED'));
    expect(result.current.state.connection).toBe('live');
  });

  it('uses successive original control receipts after read denial without resuming or sending', async () => {
    const { sessionControl } = await import('./sessionApi');
    const { sendSessionInput } = await import('./submission');
    mocks.items.mockResolvedValue({ items: [], through: 100, hasMore: false, policyRevision: 1 });
    const { result } = renderHook(() => useSessionView('s1'));
    await waitFor(() => expect(result.current.state.status).toBe('ready'));
    mocks.detail.mockRejectedValue(new ApiError(403, 'forbidden'));
    await act(async () => {
      await result.current.refresh();
    });
    expect(result.current.state.session).toBeNull();
    vi.mocked(sessionControl)
      .mockResolvedValueOnce({ ok: true, outcome: 'stopped', controlRevision: 1, stopEpoch: 1 })
      .mockResolvedValueOnce({ ok: true, outcome: 'stopped', controlRevision: 2, stopEpoch: 2 });
    await act(async () => {
      await result.current.stop();
      await result.current.stop();
      await result.current.resume();
      expect(await result.current.submit({ text: 'unsent', attachments: [] })).toMatchObject({
        ok: false
      });
    });
    expect(sessionControl).toHaveBeenNthCalledWith(
      1,
      's1',
      expect.objectContaining({ action: 'stop', scope: 'run', expectedControlRevision: 0 })
    );
    expect(sessionControl).toHaveBeenNthCalledWith(
      2,
      's1',
      expect.objectContaining({ action: 'stop', scope: 'run', expectedControlRevision: 1 })
    );
    expect(sessionControl).toHaveBeenCalledTimes(2);
    expect(sendSessionInput).not.toHaveBeenCalled();
    expect(result.current.state.session).toBeNull();
    expect(result.current.state.connection).toBe('revoked');
  });

  it('sends the explicitly selected Agent instance through the original submission path', async () => {
    const { sendSessionInput } = await import('./submission');
    vi.mocked(sendSessionInput).mockResolvedValue({
      sessionId: 'created',
      disposition: 'scheduled'
    } as never);
    const { result } = renderHook(() => useSessionView(null));
    await act(async () => {
      await result.current.submit({
        text: '使用这个安装',
        attachments: [],
        agentId: '019f0000-0000-7000-8000-000000000001',
        agentInstallationId: '019f0000-0000-7000-8000-000000000002',
        agentInstallationRevisionId: '019f0000-0000-7000-8000-000000000003'
      });
    });
    expect(sendSessionInput).toHaveBeenCalledWith(
      'owner:new',
      expect.objectContaining({
        agentId: '019f0000-0000-7000-8000-000000000001',
        agentInstallationId: '019f0000-0000-7000-8000-000000000002',
        agentInstallationRevisionId: '019f0000-0000-7000-8000-000000000003'
      })
    );
  });

  it('submits new project conversations to the selected project', async () => {
    mocks.location.search = '?project=project-id';
    const { sendSessionInput } = await import('./submission');
    vi.mocked(sendSessionInput).mockResolvedValue({ sessionId: 'created' } as never);
    const { result } = renderHook(() => useSessionView(null));
    await act(async () => {
      await result.current.submit({ text: '项目任务', attachments: [] });
    });
    expect(sendSessionInput).toHaveBeenCalledWith(
      'owner:project:project-id',
      expect.objectContaining({ projectId: 'project-id' })
    );
  });
  it('reconciles accepted input after a restart even without SSE events, then stops polling', async () => {
    vi.useFakeTimers();
    const pending = {
      ...detail(),
      inputs: [
        {
          id: 'input',
          inputSeq: 1,
          kind: 'advance' as const,
          status: 'accepted' as const,
          targetRunId: null,
          claim: null,
          blockedReason: null,
          createdAt: ''
        }
      ]
    };
    mocks.detail.mockResolvedValue(pending);
    mocks.items.mockResolvedValue({ items: [], through: 100, hasMore: false, policyRevision: 1 });
    const { result } = renderHook(() => useSessionView('s1'));
    await act(async () => {});
    expect(result.current.state.inputs[0]?.status).toBe('accepted');
    mocks.detail.mockResolvedValue({
      ...pending,
      inputs: [{ ...pending.inputs[0]!, status: 'processed' }]
    });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(3000);
    });
    expect(result.current.state.inputs[0]?.status).toBe('processed');
    const reads = mocks.detail.mock.calls.length;
    await act(async () => {
      await vi.advanceTimersByTimeAsync(6000);
    });
    expect(mocks.detail).toHaveBeenCalledTimes(reads);
  });
  it.each([
    { phase: 'initial snapshot', kind: 'agent_message' as const },
    { phase: 'item delta', kind: 'agent_message' as const },
    { phase: 'initial snapshot', kind: 'notice' as const },
    { phase: 'item delta', kind: 'notice' as const }
  ])(
    'clears the live run when $phase contains a $kind settlement before its SSE notification',
    async ({ phase, kind }) => {
      const running = { ...detail(), liveRun: { runId: 'r1', status: 'running' } };
      mocks.detail
        .mockResolvedValueOnce(running)
        .mockResolvedValue({ ...detail(), eventHead: 102 });
      const settled = {
        ...item('run:r1', 102),
        kind,
        payload: { runId: 'r1', status: 'succeeded', text: '完成' }
      };
      const page = { items: [settled], through: 102, hasMore: false, policyRevision: 1 };
      let finish!: (value: unknown) => void;
      if (phase === 'initial snapshot') {
        mocks.items.mockImplementationOnce(
          () =>
            new Promise((resolve) => {
              finish = resolve;
            })
        );
      } else {
        mocks.items.mockResolvedValueOnce({
          items: [],
          through: 100,
          hasMore: false,
          policyRevision: 1
        });
      }
      mocks.items.mockResolvedValue(page);
      const { result } = renderHook(() => useSessionView('s1'));
      await waitFor(() => expect(mocks.stream).toHaveBeenCalledTimes(1));
      const handlers = mocks.stream.mock.calls[0][2];
      const notify = (type: string, seq: string, itemId: string) =>
        handlers.onEnvelope({
          kind: 'events',
          page: {
            cursor: seq,
            policyRevision: 1,
            hasMore: false,
            events: [{ type, seq, itemId, payload: {} }]
          }
        });
      if (phase === 'initial snapshot') {
        if (kind === 'agent_message') act(() => notify('run.settled', '102', 'run:r1'));
        await act(async () => finish(page));
      } else {
        await waitFor(() => expect(result.current.state.liveRun).toEqual(running.liveRun));
        act(() => notify('call.updated', '101', 'call:c1'));
        await waitFor(() => expect(result.current.state.items['run:r1']).toEqual(settled));
        // The committed run item is enough to request authoritative detail;
        // a delayed/missing settlement notification must not strand Stop.
      }
      await waitFor(() => expect(result.current.state.liveRun).toBeNull());
      expect(result.current.state.items['run:r1']).toEqual(settled);
      expect(mocks.detail).toHaveBeenCalledTimes(2);
    }
  );

  it('reconciles a failed run without SSE and stops reading after settlement', async () => {
    vi.useFakeTimers();
    const running = { ...detail(), liveRun: { runId: 'r1', status: 'running' } };
    mocks.detail.mockResolvedValue(running);
    const failed = {
      ...item('run:r1', 102),
      kind: 'agent_message' as const,
      payload: { runId: 'r1', status: 'failed', lastEventType: 'run.settled' }
    };
    mocks.items.mockResolvedValue({
      items: [failed],
      through: 102,
      hasMore: false,
      policyRevision: 1
    });
    const { result } = renderHook(() => useSessionView('s1'));
    await act(async () => {});
    expect(mocks.detail).toHaveBeenCalledTimes(2);
    expect(result.current.state.liveRun).toEqual(running.liveRun);
    mocks.detail.mockResolvedValue({ ...detail(), eventHead: 102 });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(3000);
    });
    expect(result.current.state.liveRun).toBeNull();
    expect(result.current.state.items[failed.itemId]).toEqual(failed);
    const reads = mocks.detail.mock.calls.length;
    await act(async () => {
      await vi.advanceTimersByTimeAsync(9000);
    });
    expect(mocks.detail).toHaveBeenCalledTimes(reads);
  });

  it('does not treat a failed call or another run settlement as the active run ending', async () => {
    const running = { ...detail(), liveRun: { runId: 'r1', status: 'running' } };
    mocks.detail.mockResolvedValue(running);
    mocks.items.mockResolvedValue({
      items: [
        { ...item('call:c1', 101), kind: 'call', payload: { runId: 'r1', status: 'failed' } },
        {
          ...item('notice:n1', 101),
          kind: 'notice',
          payload: { runId: 'r1', status: 'failed', lastEventType: 'run.settled' }
        },
        {
          ...item('run:other', 102),
          kind: 'agent_message',
          payload: { runId: 'other', status: 'failed', lastEventType: 'run.settled' }
        }
      ],
      through: 102,
      hasMore: false,
      policyRevision: 1
    });
    const { result } = renderHook(() => useSessionView('s1'));
    await waitFor(() => expect(result.current.state.status).toBe('ready'));
    expect(result.current.state.liveRun).toEqual(running.liveRun);
    expect(mocks.detail).toHaveBeenCalledTimes(1);
  });

  it('reconciles a settlement received during a detail refresh even when its head already matches', async () => {
    const running = { ...detail(), liveRun: { runId: 'r1', status: 'running' } };
    mocks.detail
      .mockResolvedValueOnce(running)
      .mockResolvedValueOnce({ ...running, eventHead: 102 })
      .mockResolvedValue({ ...detail(), eventHead: 102 });
    const settled = {
      ...item('run:r1', 102),
      kind: 'agent_message' as const,
      payload: { runId: 'r1', status: 'succeeded', text: '完成' }
    };
    const page = { items: [settled], through: 102, hasMore: false, policyRevision: 1 };
    let finish!: (value: unknown) => void;
    mocks.items
      .mockResolvedValueOnce({ items: [], through: 100, hasMore: false, policyRevision: 1 })
      .mockImplementationOnce(
        () =>
          new Promise((resolve) => {
            finish = resolve;
          })
      )
      .mockResolvedValue(page);
    const { result } = renderHook(() => useSessionView('s1'));
    await waitFor(() => expect(result.current.state.liveRun).toEqual(running.liveRun));
    await waitFor(() => expect(mocks.stream).toHaveBeenCalledTimes(1));
    let refresh!: Promise<void>;
    act(() => {
      refresh = result.current.refresh();
    });
    await waitFor(() => expect(mocks.items).toHaveBeenCalledTimes(2));
    act(() =>
      mocks.stream.mock.calls[0][2].onEnvelope({
        kind: 'events',
        page: {
          cursor: '102',
          policyRevision: 1,
          hasMore: false,
          events: [{ type: 'run.settled', seq: '102', itemId: 'run:r1', payload: {} }]
        }
      })
    );
    await act(async () => {
      finish(page);
      await refresh;
    });
    await waitFor(() => expect(result.current.state.liveRun).toBeNull());
    expect(mocks.detail).toHaveBeenCalledTimes(3);
    expect(result.current.state.items['run:r1']).toEqual(settled);
  });

  it('buffers real reasoning and text while the initial authorized item snapshot is loading', async () => {
    let finish!: (value: unknown) => void;
    mocks.items.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          finish = resolve;
        })
    );
    const { result } = renderHook(() => useSessionView('s1'));
    await waitFor(() => expect(mocks.stream).toHaveBeenCalledTimes(1));
    expect(result.current.state.status).toBe('loading');
    const handlers = mocks.stream.mock.calls[0][2];
    const frame = {
      sessionId: 's1',
      runId: 'r1',
      itemId: 'reply',
      attemptId: 'a1',
      streamEpoch: 'e1',
      chunkIndex: 0,
      contentKind: 'reasoning',
      delta: '真实思考'
    };
    act(() => {
      handlers.onEnvelope({ kind: 'preview', frame });
      handlers.onEnvelope({
        kind: 'preview',
        frame: {
          ...frame,
          chunkIndex: 1,
          contentKind: 'text',
          delta: '真实正文'
        }
      });
      handlers.onEnvelope({
        kind: 'events',
        page: {
          events: [],
          cursor: 'tail-after-snapshot',
          policyRevision: 1,
          hasMore: false
        }
      });
    });
    expect(result.current.state.previews).toEqual({});
    await act(async () =>
      finish({
        items: [],
        through: 100,
        cursor: 'snapshot-before-tail',
        hasMore: false,
        policyRevision: 1
      })
    );
    expect(previewText(result.current.state, 'reply', 'reasoning')).toBe('真实思考');
    expect(previewText(result.current.state, 'reply')).toBe('真实正文');
    expect(previewPhase(result.current.state, 'reply')).toBe('streaming');
    expect(mocks.stream).toHaveBeenCalledTimes(1);
    expect(result.current.state.cursor).toBe('tail-after-snapshot');
    const visibility = vi.spyOn(document, 'visibilityState', 'get').mockReturnValue('hidden');
    act(() => document.dispatchEvent(new Event('visibilitychange')));
    act(() => {
      visibility.mockReturnValue('visible');
      document.dispatchEvent(new Event('visibilitychange'));
    });
    await waitFor(() => expect(mocks.stream).toHaveBeenCalledTimes(2));
    expect(mocks.stream.mock.calls[1][1]).toBe('tail-after-snapshot');
  });

  it('retains the first chunk across a burst of small deltas before the initial read finishes', async () => {
    let finish!: (value: unknown) => void;
    mocks.items.mockImplementationOnce(() => new Promise((resolve) => (finish = resolve)));
    const { result } = renderHook(() => useSessionView('s1'));
    await waitFor(() => expect(mocks.stream).toHaveBeenCalledTimes(1));
    const { onEnvelope } = mocks.stream.mock.calls[0][2];
    act(() => {
      for (let i = 0; i <= 512; i++)
        onEnvelope({
          kind: 'preview',
          frame: {
            sessionId: 's1',
            runId: 'r1',
            itemId: 'reply',
            attemptId: 'a1',
            streamEpoch: 'e1',
            chunkIndex: i,
            delta: i === 0 ? '开始' : '文'
          }
        });
    });
    await act(async () => finish({ items: [], through: 100, policyRevision: 1 }));
    expect(previewText(result.current.state, 'reply')).toBe('开始' + '文'.repeat(512));
  });

  it('does not resurrect buffered preview text when the initial snapshot already contains its receipt', async () => {
    let finish!: (value: unknown) => void;
    mocks.items.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          finish = resolve;
        })
    );
    const { result } = renderHook(() => useSessionView('s1'));
    await waitFor(() => expect(mocks.stream).toHaveBeenCalledTimes(1));
    act(() =>
      mocks.stream.mock.calls[0][2].onEnvelope({
        kind: 'preview',
        frame: {
          sessionId: 's1',
          runId: 'r1',
          itemId: 'reply',
          attemptId: 'a1',
          streamEpoch: 'e1',
          chunkIndex: 0,
          delta: '未确认部分'
        }
      })
    );
    await act(async () =>
      finish({
        items: [
          {
            ...item('reply', 100),
            kind: 'agent_message',
            payload: { text: '已保存完整回复' }
          }
        ],
        through: 100,
        hasMore: false,
        policyRevision: 1
      })
    );
    expect(result.current.state.previews).toEqual({});
    expect(result.current.state.items.reply.payload).toEqual({ text: '已保存完整回复' });
  });

  it('cancels initial hydration and discards buffered content when the stream reports revoked access', async () => {
    let finish!: (value: unknown) => void;
    mocks.items.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          finish = resolve;
        })
    );
    const { result } = renderHook(() => useSessionView('s1'));
    await waitFor(() => expect(mocks.stream).toHaveBeenCalledTimes(1));
    const handlers = mocks.stream.mock.calls[0][2];
    act(() => {
      handlers.onEnvelope({
        kind: 'preview',
        frame: {
          sessionId: 's1',
          runId: 'r1',
          itemId: 'reply',
          attemptId: 'a1',
          streamEpoch: 'e1',
          chunkIndex: 0,
          delta: '撤销前片段'
        }
      });
      handlers.onServerError('SESSION_REVOKED');
      handlers.onOpeningCursor('late-cursor');
    });
    expect(mocks.items.mock.calls[0][1].signal.aborted).toBe(true);
    await act(async () =>
      finish({
        items: [item('late-content', 100)],
        through: 100,
        hasMore: false,
        policyRevision: 1
      })
    );
    expect(result.current.state.connection).toBe('revoked');
    expect(mocks.detail).toHaveBeenCalledTimes(1);
    expect(result.current.state.items).toEqual({});
    expect(result.current.state.previews).toEqual({});
  });

  it('deduplicates item history while retaining session facts and events beyond a lagging projection', async () => {
    let finish!: (value: unknown) => void;
    mocks.items.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          finish = resolve;
        })
    );
    const { result } = renderHook(() => useSessionView('s1'));
    await waitFor(() => expect(mocks.stream).toHaveBeenCalledTimes(1));
    const handlers = mocks.stream.mock.calls[0][2];
    act(() =>
      handlers.onEnvelope({
        kind: 'events',
        page: {
          cursor: 'old-history-cursor',
          policyRevision: 1,
          hasMore: false,
          events: [
            { type: 'input.accepted', seq: '70', payload: {} },
            { type: 'call.updated', seq: '80', itemId: 'older-than-window', payload: {} }
          ]
        }
      })
    );
    await act(async () => finish({ items: [], through: 90, hasMore: false, policyRevision: 1 }));
    // The item snapshot proves only item coverage, not the independently read
    // input/run state. Session facts must still request authoritative refresh.
    expect(result.current.state.needsResync).toBe(true);
    expect(result.current.state.itemsBehind).toBe(false);
    // Detail eventHead is 100, but only the projection through 90 is confirmed.
    act(() =>
      handlers.onEnvelope({
        kind: 'events',
        page: {
          cursor: 'new-event-cursor',
          policyRevision: 1,
          hasMore: false,
          events: [{ type: 'call.updated', seq: '95', itemId: 'not-yet-projected', payload: {} }]
        }
      })
    );
    expect(result.current.state.itemsBehind).toBe(true);
    expect(result.current.state.cursor).toBe('new-event-cursor');
  });

  async function holdAdmission() {
    const { sendSessionInput } = await import('./submission');
    let accept!: () => void;
    let refuse!: () => void;
    vi.mocked(sendSessionInput).mockReturnValueOnce(
      new Promise((resolve, reject) => {
        accept = () =>
          resolve({
            status: 'accepted',
            sessionId: 's1',
            inputId: 'new',
            disposition: 'scheduled',
            commandReceiptId: 'receipt',
            eventCursor: '101',
            inputSeq: 2
          });
        refuse = () => reject(new ApiError(403, 'forbidden'));
      })
    );
    return { accept, refuse };
  }

  it.each(['receipt', 'timeline'])(
    'shows the outgoing message once until the projected row arrives (%s first)',
    async (first) => {
      const text = '再说一次';
      const { accept } = await holdAdmission();
      const previous = { ...item('input:old', 100), payload: { text } };
      const row = { ...item('input:new', 101), payload: { text } };
      mocks.items.mockResolvedValue({ items: first === 'receipt' ? [] : [previous], through: 100 });
      const { result } = renderHook(() => useSessionView('s1'));
      await waitFor(() => expect(result.current.state.status).toBe('ready'));
      let submitted!: Promise<unknown>;
      act(() => {
        submitted = result.current.submit({ text, attachments: [] });
      });
      expect(result.current.outgoingMessage).toBe(text);
      expect(result.current.submitting).toBe(true);
      expect(result.current.state.items[row.itemId]).toBeUndefined();
      const project = async () => {
        mocks.items.mockResolvedValue({ items: [row], through: 101 });
        await act(async () => result.current.refresh());
        expect(result.current.outgoingMessage).toBeUndefined();
        expect(result.current.state.items[row.itemId]).toEqual(row);
      };
      if (first === 'timeline') await project();
      await act(async () => {
        accept();
        await submitted;
      });
      expect(result.current.submitting).toBe(false);
      if (first === 'receipt') {
        expect(result.current.outgoingMessage).toBe(text);
        await project();
      }
      expect(result.current.outgoingMessage).toBeUndefined();
    }
  );

  it('removes a refused message and keeps pending queue submissions out of the timeline', async () => {
    mocks.items.mockResolvedValue({ items: [], through: 100 });
    const { result } = renderHook(() => useSessionView('s1'));
    await waitFor(() => expect(result.current.state.status).toBe('ready'));
    for (const kind of ['advance', 'queue', 'steer'] as const) {
      const { refuse } = await holdAdmission();
      let submitted!: Promise<unknown>;
      act(() => {
        submitted = result.current.submit({ kind, text: '草稿', attachments: [] });
      });
      expect(result.current.outgoingMessage).toBe(kind === 'advance' ? '草稿' : undefined);
      await act(async () => {
        refuse();
        expect(await submitted).toMatchObject({ ok: false });
      });
      expect(result.current.outgoingMessage).toBeUndefined();
    }
  });

  it('clears an outgoing message on revocation even when admission completes later', async () => {
    mocks.items.mockResolvedValue({ items: [], through: 100 });
    const { accept } = await holdAdmission();
    const { result } = renderHook(() => useSessionView('s1'));
    await waitFor(() => expect(result.current.state.status).toBe('ready'));
    let submitted!: Promise<unknown>;
    act(() => {
      submitted = result.current.submit({ text: '手机消息', attachments: [] });
    });
    expect(result.current.outgoingMessage).toBe('手机消息');
    act(() => mocks.stream.mock.calls[0]![2].onServerError('SESSION_REVOKED'));
    expect(result.current.outgoingMessage).toBeUndefined();
    await act(async () => {
      accept();
      await submitted;
    });
    expect(result.current.outgoingMessage).toBeUndefined();
    expect(result.current.state.connection).toBe('revoked');
  });

  it.each(['/', '/session', '/session?project=project-id'])(
    'keeps the first message visible from %s until the new session has loaded',
    async (entryPath) => {
      const { sendSessionInput } = await import('./submission');
      const sessionId = 'new-home-session';
      const text = '你好';
      const userMessage = { ...item('input:first', 2), sessionId, payload: { text } };
      vi.mocked(sendSessionInput).mockResolvedValue({
        sessionId,
        disposition: 'scheduled'
      } as never);
      let finishItems!: (page: { items: SessionItemView[]; through: number }) => void;
      mocks.items.mockReturnValue(new Promise((resolve) => (finishItems = resolve)));
      mocks.detail.mockResolvedValue({
        ...detail(),
        session: { ...detail().session, id: sessionId }
      });
      const [pathname, search = ''] = entryPath.split('?');
      mocks.location.pathname = pathname!;
      mocks.location.search = search ? '?' + search : '';
      const home = renderHook(() => useSessionView(null));
      await act(async () => {
        await home.result.current.submit({ text, attachments: [] });
      });
      expect(mocks.navigate).toHaveBeenCalledWith(`/session/${sessionId}`, expect.anything());
      home.unmount();

      mocks.location.pathname = `/session/${sessionId}`;
      const session = renderHook(() => useSessionView(sessionId));
      expect(session.result.current.acceptedFirstMessage).toBe(text);
      await act(async () => finishItems({ items: [userMessage], through: 2 }));
      expect(session.result.current.acceptedFirstMessage).toBeUndefined();
      expect(session.result.current.state.items[userMessage.itemId]).toEqual(userMessage);
    }
  );

  it('preserves accepted first-turn preferences before navigating without copying sent attachments', async () => {
    mocks.location.search = '?panel=files&prompt=starter';
    const { sendSessionInput } = await import('./submission');
    const accepted = { sessionId: 'created', disposition: 'scheduled' };
    vi.mocked(sendSessionInput).mockResolvedValue(accepted as never);
    const preferences = {
      modelId: 'qwen-catalog',
      knowledgeBaseIds: ['knowledge'],
      plugins: [{ installationId: 'installed', controlVersion: 2, operations: ['text.normalize'] }],
      executionOptions: { approvalMode: 'on_demand' as const, modelParameters: { temperature: 0 } },
      runtimeMode: { id: 'react', revision: 'r1' }
    };
    const skills = [{ skillId: 'summary', revisionId: 'r2' }];
    mocks.navigate.mockImplementation(() => {
      expect(loadSessionCapabilities('owner', 'session:created')).toEqual(preferences);
      expect(loadSessionSkillSelections('owner', 'session:created')).toEqual(skills);
    });
    const { result } = renderHook(() => useSessionView(null));
    await act(async () => {
      expect(
        await result.current.submit({
          text: '材料',
          attachments: [{ fileId: 'sent-file' } as never],
          resourceReferences: [{ resourceId: 'sent-resource', versionRef: 'v1' }],
          skills,
          ...preferences
        })
      ).toMatchObject({ ok: true, sessionId: 'created' });
    });
    expect(mocks.navigate).toHaveBeenCalledWith('/session/created?panel=files', {
      replace: true,
      state: {
        workspaceContinuation: {
          from: 'tenant:owner:session:new',
          to: 'tenant:owner:session:created'
        }
      }
    });
    expect(localStorage.getItem('keeco.session.attachments.owner.session:created')).toBeNull();
    expect(localStorage.getItem('keeco.session.references.owner.session:created')).toBeNull();
    expect(loadSessionCapabilities('other-user', 'session:created').modelId).toBe('auto');

    // An idempotent replay must not replace later preferences in that session.
    saveSessionCapabilities('owner', 'session:created', { ...preferences, modelId: 'changed' });
    saveSessionSkillSelections('owner', 'session:created', []);
    mocks.navigate.mockImplementation(() => {});
    await act(async () => {
      await result.current.submit({ text: '材料', attachments: [], ...preferences, skills });
    });
    expect(loadSessionCapabilities('owner', 'session:created').modelId).toBe('changed');
    expect(loadSessionSkillSelections('owner', 'session:created')).toEqual([]);
  });

  it('does not seed preferences or navigate when new-session admission fails', async () => {
    const { sendSessionInput } = await import('./submission');
    vi.mocked(sendSessionInput).mockRejectedValue(new ApiError(422, 'refused'));
    const { result } = renderHook(() => useSessionView(null));
    await act(async () => {
      expect(
        await result.current.submit({ text: '材料', attachments: [], modelId: 'qwen-catalog' })
      ).toMatchObject({ ok: false });
    });
    expect(mocks.navigate).not.toHaveBeenCalled();
    expect(localStorage.length).toBe(0);
  });

  it('releases hidden-tab streams and resumes from the last durable cursor without submitting', async () => {
    const visibility = vi.spyOn(document, 'visibilityState', 'get').mockReturnValue('hidden');
    mocks.items.mockResolvedValue({ items: [], through: 100, hasMore: false, policyRevision: 1 });
    const { result } = renderHook(() => useSessionView('s1'));
    await waitFor(() => expect(result.current.state.status).toBe('ready'));
    expect(mocks.stream).not.toHaveBeenCalled();
    act(() => {
      visibility.mockReturnValue('visible');
      document.dispatchEvent(new Event('visibilitychange'));
    });
    await waitFor(() => expect(mocks.stream).toHaveBeenCalledTimes(1));
    const [sessionId, cursor, handlers, signal] = mocks.stream.mock.calls[0];
    act(() =>
      handlers.onEnvelope({
        kind: 'events',
        page: {
          events: [],
          cursor: 'durable-cursor',
          hasMore: false
        }
      })
    );
    act(() => {
      visibility.mockReturnValue('hidden');
      document.dispatchEvent(new Event('visibilitychange'));
    });
    expect(signal.aborted).toBe(true);
    expect(mocks.stream).toHaveBeenCalledTimes(1);
    act(() => {
      visibility.mockReturnValue('visible');
      document.dispatchEvent(new Event('visibilitychange'));
    });
    await waitFor(() => expect(mocks.stream).toHaveBeenCalledTimes(2));
    expect(sessionId).toBe('s1');
    expect(cursor).toBeUndefined();
    expect(mocks.stream.mock.calls[1][1]).toBe('durable-cursor');
    const { sendSessionInput } = await import('./submission');
    expect(sendSessionInput).not.toHaveBeenCalled();
  });

  it('propagates a rename conflict while refreshing the authoritative title', async () => {
    mocks.items.mockResolvedValue({ items: [], through: 100, hasMore: false, policyRevision: 1 });
    const { result } = renderHook(() => useSessionView('s1'));
    await waitFor(() => expect(result.current.state.status).toBe('ready'));
    const { renameSession } = await import('./sessionApi');
    vi.mocked(renameSession).mockRejectedValueOnce(new ApiError(409, 'revision conflict'));
    mocks.detail.mockResolvedValue({
      ...detail(),
      session: { ...detail().session, title: '并发修改的新名称', revision: 1 }
    });
    await act(async () => {
      await expect(result.current.rename('未保存的名称')).rejects.toThrow('revision conflict');
    });
    await waitFor(() => expect(result.current.state.session?.title).toBe('并发修改的新名称'));
    expect(renameSession).toHaveBeenCalledWith('s1', {
      expectedRevision: 0,
      title: '未保存的名称'
    });
  });

  it('clears the previous identity on logout and only resumes reads after login without submitting', async () => {
    mocks.items.mockResolvedValue({
      items: [item('private-content', 100)],
      through: 100,
      hasMore: false,
      policyRevision: 1
    });
    const { result, rerender } = renderHook(() => useSessionView('s1'));
    await waitFor(() => expect(result.current.state.status).toBe('ready'));
    const streamSignal = mocks.stream.mock.calls[0]?.[3] as AbortSignal;
    expect(result.current.state.items['private-content']).toBeTruthy();
    mocks.user = null;
    rerender();
    await waitFor(() => expect(Object.keys(result.current.state.items)).toHaveLength(0));
    expect(streamSignal.aborted).toBe(true);
    const readsBefore = mocks.detail.mock.calls.length;
    await act(async () => {
      await result.current.refresh();
    });
    expect(mocks.detail).toHaveBeenCalledTimes(readsBefore);
    mocks.user = { id: 'owner', tenantId: 'tenant' };
    rerender();
    await waitFor(() => expect(result.current.state.status).toBe('ready'));
    expect(result.current.state.items['private-content']).toBeTruthy();
    const { sendSessionInput } = await import('./submission');
    expect(sendSessionInput).not.toHaveBeenCalled();
  });
  it('recovers initial reads after a transient outage and starts streaming without resubmission', async () => {
    vi.useFakeTimers();
    mocks.detail.mockRejectedValueOnce(new ApiError(503, 'temporarily unavailable'));
    mocks.items.mockResolvedValue({
      items: [item('saved', 100)],
      through: 100,
      hasMore: false,
      policyRevision: 1
    });
    const { result } = renderHook(() => useSessionView('s1'));
    await act(async () => {});
    expect(result.current.state.status).toBe('error');
    expect(mocks.stream).toHaveBeenCalledTimes(1);
    await act(async () => {
      await vi.advanceTimersByTimeAsync(1000);
    });
    expect(result.current.state.status).toBe('ready');
    expect(result.current.state.items.saved).toBeTruthy();
    expect(mocks.detail).toHaveBeenCalledTimes(2);
    expect(mocks.stream).toHaveBeenCalledTimes(1);
  });

  it('resumes a remote snapshot without waiting for a suspended native read', async () => {
    vi.spyOn(await import('./SessionAccess'), 'useRemoteSession').mockReturnValue({
      deviceId: 'remote-device',
      pairingId: 'pair',
      grantId: 'grant',
      sessionId: 's1'
    });
    const visibility = vi.spyOn(document, 'visibilityState', 'get').mockReturnValue('visible');
    let rejectOld!: (reason: unknown) => void;
    mocks.detail.mockImplementationOnce(
      () =>
        new Promise((_resolve, reject) => {
          rejectOld = reject;
        })
    );
    mocks.items.mockResolvedValue({
      items: [item('restored', 100)],
      through: 100,
      policyRevision: 1
    });
    const { result } = renderHook(() => useSessionView('s1'));
    await waitFor(() => expect(mocks.detail).toHaveBeenCalledTimes(1));
    const signal = mocks.detail.mock.calls[0]![1] as AbortSignal;
    visibility.mockReturnValue('hidden');
    act(() => document.dispatchEvent(new Event('visibilitychange')));
    visibility.mockReturnValue('visible');
    act(() => document.dispatchEvent(new Event('visibilitychange')));
    await waitFor(() => expect(result.current.state.items.restored).toBeTruthy());
    expect(signal.aborted).toBe(true);
    await act(async () => {
      rejectOld(new ApiError(403, 'old grant'));
    });
    expect(result.current.state.status).toBe('ready');
    expect(result.current.state.connection).not.toBe('revoked');
  });

  it('reopens the remote tail for a restored grant on the same route and applies idle polls', async () => {
    vi.spyOn(await import('./SessionAccess'), 'useRemoteSession').mockReturnValue({
      deviceId: 'remote-device',
      pairingId: 'pair',
      grantId: 'grant',
      sessionId: 's1'
    });
    const remote = detail();
    remote.session.remoteAccess = { deviceId: 'remote-device', actions: ['read'] };
    mocks.detail.mockResolvedValue(remote);
    mocks.items.mockResolvedValue({ items: [item('saved', 100)], through: 100, policyRevision: 1 });
    const { result } = renderHook(() => useSessionView('s1'));
    await waitFor(() => expect(result.current.state.items.saved).toBeTruthy());
    const previous = mocks.stream.mock.calls[0]!;
    await act(async () => {
      previous[2].onServerError('SESSION_REVOKED');
      await result.current.refresh();
    });
    expect(previous[3].aborted).toBe(true);
    await waitFor(() => expect(mocks.stream).toHaveBeenCalledTimes(2));
    expect(result.current.state.connection).toBe('connecting');
    const events = mocks.stream.mock.calls[1]![2];
    act(() => events.onServerError('STREAM_DISCONNECTED'));
    expect(result.current.state.connection).toBe('reconnecting');
    act(() => {
      events.onEnvelope({
        kind: 'events',
        page: { events: [], cursor: 'restored-cursor', policyRevision: 1, resyncRequired: false }
      });
    });
    expect(result.current.state).toMatchObject({ connection: 'live', cursor: 'restored-cursor' });
    expect(result.current.state.items.saved).toBeTruthy();
    act(() => window.dispatchEvent(new Event('offline')));
    expect(result.current.state.connection).toBe('offline');
  });

  it('keeps the first remote read failure actionable while retrying and permits manual recovery', async () => {
    vi.useFakeTimers();
    vi.spyOn(await import('./SessionAccess'), 'useRemoteSession').mockReturnValue({
      deviceId: 'remote-device',
      pairingId: 'pair',
      grantId: 'grant',
      sessionId: 's1'
    });
    mocks.items.mockResolvedValue({
      items: [item('returned', 20)],
      through: 20,
      policyRevision: 1
    });
    mocks.detail
      .mockRejectedValueOnce(new ApiError(503, '设备离线'))
      .mockImplementationOnce(() => new Promise(() => {}));
    const { result } = renderHook(() => useSessionView('s1'));
    await act(async () => {});
    expect(result.current.state).toMatchObject({ status: 'error', error: '设备离线' });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(1000);
    });
    expect(mocks.detail).toHaveBeenCalledTimes(2);
    expect(result.current.state).toMatchObject({ status: 'error', error: '设备离线' });
    const retrySignal = mocks.detail.mock.calls[1]![1] as AbortSignal;
    await act(async () => {
      await result.current.reconnect();
    });
    expect(retrySignal.aborted).toBe(true);
    expect(result.current.state.status).toBe('ready');
    expect(result.current.state.items.returned).toBeTruthy();
  });

  it('does not retry revoked access and cancels a pending retry when leaving the session', async () => {
    vi.useFakeTimers();
    mocks.detail.mockRejectedValueOnce(new ApiError(403, 'forbidden'));
    const first = renderHook(() => useSessionView('s1'));
    await act(async () => {
      await vi.advanceTimersByTimeAsync(20000);
    });
    expect(mocks.detail).toHaveBeenCalledTimes(1);
    first.unmount();
    mocks.detail.mockRejectedValueOnce(new ApiError(503, 'unavailable'));
    const second = renderHook(() => useSessionView('s1'));
    await act(async () => {});
    second.unmount();
    await act(async () => {
      await vi.advanceTimersByTimeAsync(20000);
    });
    expect(mocks.detail).toHaveBeenCalledTimes(2);
  });

  it('keeps a buffered title event even when the item watermark already covers it', async () => {
    let finish!: (value: unknown) => void;
    mocks.items.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          finish = resolve;
        })
    );
    const { result } = renderHook(() => useSessionView('s1'));
    await waitFor(() => expect(mocks.stream).toHaveBeenCalledTimes(1));
    act(() =>
      mocks.stream.mock.calls[0][2].onEnvelope({
        kind: 'events',
        page: {
          cursor: 'renamed',
          policyRevision: 1,
          resyncRequired: false,
          events: [
            { type: 'session.renamed', seq: '101', payload: { title: '更新后的标题', revision: 1 } }
          ]
        }
      })
    );
    await act(async () => finish({ items: [], through: 102, hasMore: false, policyRevision: 1 }));
    await waitFor(() => expect(result.current.state.session?.title).toBe('更新后的标题'));
    expect(mocks.detail).toHaveBeenCalledTimes(1);
  });

  it('does not roll a streamed title back when an earlier detail read finishes later', async () => {
    mocks.items.mockResolvedValue({ items: [], through: 100, hasMore: false, policyRevision: 1 });
    const { result } = renderHook(() => useSessionView('s1'));
    await waitFor(() => expect(result.current.state.status).toBe('ready'));
    let finish!: (value: unknown) => void;
    mocks.items.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          finish = resolve;
        })
    );
    let refresh!: Promise<void>;
    act(() => {
      refresh = result.current.refresh();
    });
    await waitFor(() => expect(finish).toBeDefined());
    act(() =>
      mocks.stream.mock.calls[0][2].onEnvelope({
        kind: 'events',
        page: {
          cursor: 'renamed',
          policyRevision: 1,
          resyncRequired: false,
          events: [
            { type: 'session.renamed', seq: '101', payload: { title: '实时标题', revision: 1 } }
          ]
        }
      })
    );
    expect(result.current.state.session?.title).toBe('实时标题');
    mocks.detail.mockResolvedValue({
      ...detail(),
      session: { ...detail().session, title: '实时标题', revision: 1 },
      eventHead: 101
    });
    // Hold the recovery read so the stale snapshot cannot hide a visible rollback.
    let recover!: (value: unknown) => void;
    mocks.detail.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          recover = resolve;
        })
    );
    await act(async () => {
      finish({ items: [], through: 101, hasMore: false, policyRevision: 1 });
      await refresh;
    });
    expect(result.current.state.session?.title).toBe('实时标题');
    await waitFor(() => expect(recover).toBeDefined());
    await act(async () =>
      recover({
        ...detail(),
        session: { ...detail().session, title: '实时标题', revision: 1 },
        eventHead: 101
      })
    );
    expect(result.current.state.session?.title).toBe('实时标题');
  });

  it('continues streaming during an incremental refetch and replaces the preview on commit', async () => {
    mocks.items.mockResolvedValueOnce({
      items: [],
      through: 100,
      hasMore: false,
      policyRevision: 1
    });
    const { result } = renderHook(() => useSessionView('s1'));
    await waitFor(() => expect(mocks.stream).toHaveBeenCalledTimes(1));
    const handlers = mocks.stream.mock.calls[0][2] as {
      onEnvelope: (event: SessionStreamEnvelope) => void;
    };
    let finish!: (value: unknown) => void;
    mocks.items.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          finish = resolve;
        })
    );
    let refresh!: Promise<void>;
    act(() => {
      refresh = result.current.refresh();
    });
    await waitFor(() => expect(finish).toBeDefined());
    const frame = {
      sessionId: 's1',
      runId: 'r1',
      itemId: 'reply',
      attemptId: 'a1',
      streamEpoch: 'e1',
      chunkIndex: 0,
      delta: '流式'
    };
    act(() => handlers.onEnvelope({ kind: 'preview', frame }));
    act(() =>
      handlers.onEnvelope({ kind: 'preview', frame: { ...frame, chunkIndex: 1, delta: '回复' } })
    );
    expect(previewText(result.current.state, 'reply')).toBe('流式回复');
    expect(mocks.stream).toHaveBeenCalledTimes(1);
    await act(async () => {
      finish({ items: [], through: 100, hasMore: false, policyRevision: 1 });
      await refresh;
    });
    expect(previewText(result.current.state, 'reply')).toBe('流式回复');
    mocks.items.mockResolvedValueOnce({
      items: [{ ...item('reply', 101), kind: 'agent_message', payload: { text: '流式回复完成' } }],
      through: 101,
      hasMore: false,
      policyRevision: 1
    });
    await act(() => result.current.refresh());
    expect(result.current.state.previews.reply).toBeUndefined();
    expect(result.current.state.items.reply?.payload).toEqual({ text: '流式回复完成' });
    expect(mocks.stream).toHaveBeenCalledTimes(1);
  });

  it('fetches the recent page alongside detail and loads earlier messages only on demand', async () => {
    let finishDetail!: (value: SessionDetail) => void;
    mocks.detail.mockImplementationOnce(
      () => new Promise<SessionDetail>((resolve) => (finishDetail = resolve))
    );
    mocks.items.mockResolvedValueOnce({
      items: [item('recent', 100)],
      through: 100,
      before: 81,
      hasMore: true,
      cursor: 'tail-cursor',
      policyRevision: 1
    });
    const { result } = renderHook(() => useSessionView('s1'));
    await waitFor(() => expect(mocks.items).toHaveBeenCalledTimes(1));
    expect(result.current.state.status).toBe('loading');
    expect(result.current.state.itemOrder).toEqual([]);
    await act(async () => finishDetail(detail()));
    expect(result.current.state.status).toBe('ready');
    expect(mocks.items).toHaveBeenCalledTimes(1);
    expect(mocks.items.mock.calls[0][1]).toMatchObject({
      before: Number.MAX_SAFE_INTEGER,
      limit: 40
    });
    expect(result.current.hasOlder).toBe(true);
    mocks.items.mockResolvedValueOnce({
      items: [item('older', 80)],
      through: 80,
      before: 0,
      hasMore: false,
      policyRevision: 1
    });
    await act(() => result.current.loadOlder());
    expect(mocks.items.mock.calls[1][1]).toMatchObject({ before: 81, limit: 40 });
    expect(result.current.state.itemOrder).toEqual(['older', 'recent']);
    expect(result.current.hasOlder).toBe(false);
  });

  it('keeps the current history when an earlier page fails to advance and retries the same cursor', async () => {
    mocks.items
      .mockResolvedValueOnce({
        items: [item('recent', 100)],
        through: 100,
        before: 81,
        hasMore: true
      })
      .mockResolvedValueOnce({
        items: [item('repeat', 81)],
        through: 100,
        before: 81,
        hasMore: true
      })
      .mockResolvedValueOnce({
        items: [item('older', 80)],
        through: 100,
        before: 80,
        hasMore: false
      });
    const { result } = renderHook(() => useSessionView('s1'));
    await waitFor(() => expect(result.current.state.status).toBe('ready'));

    await act(() => result.current.loadOlder());
    expect(result.current.olderHistoryFailed).toBe(true);
    expect(result.current.loadingOlder).toBe(false);
    expect(result.current.state.itemOrder).toEqual(['recent']);

    await act(() => result.current.loadOlder());
    expect(mocks.items.mock.calls[2][1]).toMatchObject({ before: 81 });
    expect(result.current.olderHistoryFailed).toBe(false);
    expect(result.current.state.itemOrder).toEqual(['older', 'recent']);
  });

  it('reads past folded steps and repeated rows under one loading state until an earlier message', async () => {
    const reply = {
      ...item('reply', 100),
      kind: 'agent_message',
      payload: { runId: 'run', phase: 'final_answer', text: '最新回复' }
    };
    const earlierReply = {
      ...item('same-turn', 75),
      kind: 'agent_message',
      payload: { runId: 'run', phase: 'final_answer', text: '同一轮的旧输出' }
    };
    const step = { ...item('step', 71), kind: 'call' };
    const older = item('question', 21);
    let finish!: (value: unknown) => void;
    mocks.items
      .mockResolvedValueOnce({ items: [reply], through: 100, before: 80, hasMore: true })
      .mockResolvedValueOnce({ items: [step, earlierReply, reply], before: 60, hasMore: true })
      .mockImplementationOnce(() => new Promise((resolve) => (finish = resolve)));

    const { result } = renderHook(() => useSessionView('s1'));
    await waitFor(() => expect(result.current.state.status).toBe('ready'));
    let load!: Promise<void>;
    act(() => {
      load = result.current.loadOlder();
    });
    await waitFor(() => expect(mocks.items).toHaveBeenCalledTimes(3));
    expect(mocks.items.mock.calls[2][1]).toMatchObject({ before: 60 });
    expect(result.current.loadingOlder).toBe(true);
    expect(result.current.state.itemOrder).toEqual(['reply']);
    await act(async () => {
      finish({ items: [older, step], before: 21, hasMore: true });
      await load;
    });
    expect(mocks.items).toHaveBeenCalledTimes(3);
    expect(result.current.loadingOlder).toBe(false);
    expect(result.current.state.itemOrder).toEqual(['question', 'step', 'same-turn', 'reply']);
  });

  it('continues reading past another run’s reply when restoring a question', async () => {
    const reply = {
      ...item('reply', 100),
      kind: 'agent_message',
      payload: { runId: 'run', text: '最新回复' }
    };
    const intermediate = {
      ...item('intermediate', 75),
      kind: 'agent_message',
      payload: { runId: 'previous-run', text: '同一轮的中间回复' }
    };
    mocks.items
      .mockResolvedValueOnce({ items: [reply], through: 100, before: 80, hasMore: true })
      .mockResolvedValueOnce({ items: [intermediate], before: 60, hasMore: true })
      .mockResolvedValueOnce({ items: [item('question', 21)], before: 21, hasMore: true });
    const { result } = renderHook(() => useSessionView('s1'));
    await waitFor(() => expect(result.current.state.status).toBe('ready'));

    await act(() => result.current.loadOlder('question'));
    expect(mocks.items).toHaveBeenCalledTimes(3);
    expect(mocks.items.mock.calls[2][1]).toMatchObject({ before: 60 });
    expect(result.current.state.itemOrder).toEqual(['question', 'intermediate', 'reply']);
    expect(result.current.hasOlder).toBe(true);
  });

  it('fills a normal 40-item page across the fork boundary and pages inherited messages backwards', async () => {
    const value = detail();
    value.session.forkOrigin = {
      sourceSessionId: 'source',
      sourceTitle: '来源',
      throughSeq: 100,
      inheritedMessages: 85
    };
    mocks.detail.mockResolvedValue(value);
    mocks.items.mockResolvedValue({
      items: [item('own', 100)],
      through: 100,
      before: 0,
      hasMore: false,
      policyRevision: 1
    });
    mocks.origin.mockImplementation((_id, options) => {
      const end = options.before ?? 85;
      const start = Math.max(0, end - options.limit);
      return Promise.resolve({
        messages: Array.from({ length: end - start }, (_, i) => ({
          index: start + i,
          role: 'input',
          text: `历史 ${start + i}`
        })),
        before: start,
        hasMore: start > 0,
        policyRevision: 1
      });
    });
    const { result, rerender } = renderHook(({ id }) => useSessionView(id), {
      initialProps: { id: 's1' }
    });
    await waitFor(() => expect(result.current.state.status).toBe('ready'));
    expect(mocks.origin.mock.calls[0][1]).toMatchObject({ limit: 39 });
    expect(result.current.inheritedMessages).toHaveLength(39);
    expect(result.current.inheritedMessages[0]?.index).toBe(46);
    expect(result.current.showForkOrigin).toBe(true);
    await act(() => result.current.loadOlder());
    expect(mocks.origin.mock.calls[1][1]).toMatchObject({ before: 46, limit: 40 });
    expect(result.current.inheritedMessages).toHaveLength(79);
    await act(() => result.current.loadOlder());
    expect(result.current.inheritedMessages.map((m) => m.index)).toEqual(
      Array.from({ length: 85 }, (_, i) => i)
    );
    expect(result.current.hasOlder).toBe(false);
    expect(mocks.items).toHaveBeenCalledTimes(1);
    mocks.detail.mockResolvedValue(detail());
    rerender({ id: 's2' });
    await waitFor(() => expect(result.current.inheritedMessages).toEqual([]));
  });

  it('waits for own history to reach the boundary before loading inherited messages', async () => {
    const value = detail();
    value.session.forkOrigin = {
      sourceSessionId: 'source',
      sourceTitle: '来源',
      throughSeq: 100,
      inheritedMessages: 1
    };
    mocks.detail.mockResolvedValue(value);
    mocks.items.mockResolvedValueOnce({
      items: [item('recent', 100)],
      through: 100,
      before: 80,
      hasMore: true,
      policyRevision: 1
    });
    const { result } = renderHook(() => useSessionView('s1'));
    await waitFor(() => expect(result.current.state.status).toBe('ready'));
    expect(result.current.showForkOrigin).toBe(false);
    expect(mocks.origin).not.toHaveBeenCalled();
    mocks.items.mockResolvedValueOnce({
      items: [item('first', 2)],
      through: 100,
      before: 0,
      hasMore: false,
      policyRevision: 1
    });
    mocks.origin.mockResolvedValue({
      messages: [{ index: 0, role: 'input', text: '历史' }],
      before: 0,
      hasMore: false,
      policyRevision: 1
    });
    await act(() => result.current.loadOlder());
    expect(mocks.origin.mock.calls[0][1]).toMatchObject({ before: 1, limit: 39 });
    expect(result.current.showForkOrigin).toBe(true);
    expect(result.current.hasOlder).toBe(false);
  });

  it('discards inherited history when a pagination response reports a new access policy', async () => {
    const value = detail();
    value.session.forkOrigin = {
      sourceSessionId: 'source',
      sourceTitle: '来源',
      throughSeq: 100,
      inheritedMessages: 50
    };
    mocks.detail.mockResolvedValue(value);
    mocks.items.mockResolvedValue({
      items: [],
      through: 100,
      before: 0,
      hasMore: false,
      policyRevision: 1
    });
    mocks.origin.mockResolvedValue({
      messages: [{ index: 10, role: 'input', text: '旧权限消息' }],
      before: 10,
      hasMore: true,
      policyRevision: 1
    });
    const { result } = renderHook(() => useSessionView('s1'));
    await waitFor(() => expect(result.current.state.status).toBe('ready'));
    expect(result.current.inheritedMessages).toHaveLength(1);
    mocks.origin.mockResolvedValue({ messages: [], before: 0, hasMore: false, policyRevision: 2 });
    mocks.detail.mockResolvedValue({
      ...detail(2),
      session: {
        ...detail(2).session,
        forkOrigin: { ...value.session.forkOrigin, inheritedMessages: 0 }
      }
    });
    mocks.items.mockResolvedValue({
      items: [],
      through: 100,
      before: 0,
      hasMore: false,
      policyRevision: 2
    });
    await act(() => result.current.loadOlder());
    expect(result.current.inheritedMessages).toEqual([]);
    expect(result.current.hasOlder).toBe(false);
    expect(result.current.state.session?.policyRevision).toBe(2);
  });

  it('refreshes changed items from the watermark and keeps already loaded history', async () => {
    mocks.items.mockResolvedValueOnce({
      items: [item('recent', 100)],
      through: 100,
      before: 80,
      hasMore: true,
      policyRevision: 1
    });
    const { result } = renderHook(() => useSessionView('s1'));
    await waitFor(() => expect(result.current.state.status).toBe('ready'));
    mocks.items.mockResolvedValueOnce({
      items: [item('older', 79)],
      through: 79,
      before: 0,
      hasMore: false,
      policyRevision: 1
    });
    await act(() => result.current.loadOlder());
    mocks.items.mockResolvedValueOnce({
      items: [item('recent', 101, 2), item('new', 102)],
      through: 102,
      hasMore: false,
      policyRevision: 1
    });
    await act(() => result.current.refresh());
    expect(mocks.items.mock.calls[2][1]).toMatchObject({ after: 100 });
    expect(Object.keys(result.current.state.items).sort()).toEqual(['new', 'older', 'recent']);
    expect(result.current.state.items.recent?.revision).toBe(2);
  });

  const stepPage = (seq: number) => ({
    items: [{ ...item(`step-${seq}`, seq), kind: 'call' as const, payload: { status: 'running' } }],
    through: seq,
    cursor: `cursor-${seq}`,
    policyRevision: 1,
    hasMore: false
  });
  const stepChanged = (seq: number) =>
    mocks.stream.mock.calls[0][2].onEnvelope({
      kind: 'events',
      page: {
        cursor: `cursor-${seq}`,
        policyRevision: 1,
        events: [{ type: 'call.updated', seq: String(seq), itemId: `step-${seq}`, payload: {} }]
      }
    });

  it.each(['stream', 'snapshot', 'detail'])(
    'closes the head-poll gap once when the %s arrives first',
    async (first) => {
      const running = { ...detail(), liveRun: { runId: 'r1', status: 'running' } };
      mocks.detail
        .mockResolvedValueOnce({ ...running, eventHead: first === 'detail' ? 101 : 100 })
        .mockResolvedValue({ ...running, eventHead: 101 });
      let finish!: (value: unknown) => void;
      mocks.items
        .mockImplementationOnce(() => new Promise((resolve) => (finish = resolve)))
        .mockResolvedValue(stepPage(101));
      const { result } = renderHook(() => useSessionView('s1'));
      await waitFor(() => expect(mocks.stream).toHaveBeenCalledTimes(1));
      const head = () => mocks.stream.mock.calls[0][2].onOpeningCursor('cursor-101');
      if (first === 'stream') act(head);
      await act(async () => finish(stepPage(100)));
      if (first !== 'stream') await act(async () => head());
      await waitFor(() => expect(result.current.state.items['step-101']).toBeDefined());
      expect(mocks.items.mock.calls[1][1]).toMatchObject({ after: 100 });
      expect(mocks.items).toHaveBeenCalledTimes(2);
      expect(mocks.stream).toHaveBeenCalledTimes(1);
    }
  );

  it('ignores a matching head and late stream callbacks from a different session', async () => {
    mocks.detail.mockImplementation(async (id: string) => ({
      ...detail(),
      session: { ...detail().session, id }
    }));
    mocks.items.mockImplementation(async (id: string) => ({ items: [], through: 100, cursor: id }));
    const { result, rerender } = renderHook(({ id }) => useSessionView(id), {
      initialProps: { id: 's1' }
    });
    await waitFor(() => expect(result.current.state.session?.id).toBe('s1'));
    const previous = mocks.stream.mock.calls[0][2];
    act(() => previous.onOpeningCursor('s1'));
    rerender({ id: 's2' });
    await waitFor(() => expect(result.current.state.session?.id).toBe('s2'));
    act(() => {
      previous.onOpeningCursor('late');
      stepChanged(101);
    });
    expect(mocks.detail).toHaveBeenCalledTimes(2);
    expect(result.current.state.itemsBehind).toBe(false);
  });

  it('keeps a step newer than the refreshed item page even if detail already saw its sequence', async () => {
    mocks.detail.mockResolvedValueOnce(detail()).mockResolvedValue({ ...detail(), eventHead: 101 });
    let finish!: (value: unknown) => void;
    mocks.items
      .mockResolvedValueOnce(stepPage(100))
      .mockImplementationOnce(() => new Promise((resolve) => (finish = resolve)))
      .mockResolvedValue(stepPage(101));
    const { result } = renderHook(() => useSessionView('s1'));
    await waitFor(() => expect(result.current.state.status).toBe('ready'));
    let refresh!: Promise<void>;
    act(() => {
      refresh = result.current.refresh();
    });
    await waitFor(() => expect(mocks.items).toHaveBeenCalledTimes(2));
    vi.useFakeTimers();
    act(() => stepChanged(101));
    await act(() => vi.advanceTimersByTimeAsync(130));
    await act(async () => {
      finish(stepPage(100));
      await refresh;
    });
    await act(() => vi.advanceTimersByTimeAsync(120));
    expect(result.current.state.items['step-101']).toBeDefined();
    expect(mocks.items.mock.calls[2][1]).toMatchObject({ after: 100 });
    expect(mocks.detail).toHaveBeenCalledTimes(2);
  });

  it('rechecks a notified step when the item projection initially trails its event', async () => {
    mocks.items
      .mockResolvedValueOnce(stepPage(100))
      .mockResolvedValueOnce(stepPage(101))
      .mockResolvedValue(stepPage(102));
    const { result } = renderHook(() => useSessionView('s1'));
    await waitFor(() => expect(result.current.state.status).toBe('ready'));
    vi.useFakeTimers();
    act(() => {
      stepChanged(101);
      stepChanged(102);
    });
    await act(() => vi.advanceTimersByTimeAsync(120));
    expect(result.current.state.items['step-101']).toBeDefined();
    await act(() => vi.advanceTimersByTimeAsync(1000));
    expect(result.current.state.items['step-102']).toBeDefined();
    expect(result.current.state.itemsBehind).toBe(false);
    expect(mocks.items).toHaveBeenCalledTimes(3);
  });

  it('keeps the delta timer through a burst and rearms when React batches a fold and a new step', async () => {
    let finish!: (value: unknown) => void;
    mocks.items
      .mockResolvedValueOnce(stepPage(100))
      .mockImplementationOnce(() => new Promise((resolve) => (finish = resolve)))
      .mockResolvedValue(stepPage(103));
    const { result } = renderHook(() => useSessionView('s1'));
    await waitFor(() => expect(result.current.state.status).toBe('ready'));
    vi.useFakeTimers();
    act(() => stepChanged(101));
    await act(() => vi.advanceTimersByTimeAsync(80));
    act(() => stepChanged(102));
    await act(() => vi.advanceTimersByTimeAsync(40));
    expect(mocks.items).toHaveBeenCalledTimes(2);
    await act(async () => {
      finish({ ...stepPage(102), items: [...stepPage(101).items, ...stepPage(102).items] });
      await Promise.resolve();
      stepChanged(103);
    });
    await act(() => vi.advanceTimersByTimeAsync(120));
    expect(mocks.items.mock.calls[2][1]).toMatchObject({ after: 102 });
    expect(result.current.state.itemOrder).toEqual([
      'step-100',
      'step-101',
      'step-102',
      'step-103'
    ]);
    expect(mocks.detail).toHaveBeenCalledTimes(1);
  });

  it('reads only the item delta when a run step changes, not the whole session detail', async () => {
    mocks.items.mockResolvedValueOnce({
      items: [item('recent', 100)],
      through: 100,
      before: 0,
      hasMore: false,
      policyRevision: 1
    });
    const { result } = renderHook(() => useSessionView('s1'));
    await waitFor(() => expect(result.current.state.status).toBe('ready'));
    await waitFor(() => expect(mocks.stream).toHaveBeenCalledTimes(1));
    const handlers = mocks.stream.mock.calls[0][2];
    mocks.items.mockResolvedValueOnce({
      items: [{ ...item('step', 101), kind: 'call', payload: { status: 'running' } }],
      through: 101,
      hasMore: false,
      policyRevision: 1
    });
    act(() =>
      handlers.onEnvelope({
        kind: 'events',
        page: {
          cursor: 'step-cursor',
          policyRevision: 1,
          hasMore: false,
          events: [{ type: 'call.updated', seq: '101', itemId: 'step', payload: {} }]
        }
      })
    );
    await waitFor(() => expect(result.current.state.items.step).toBeDefined());
    expect(mocks.items.mock.calls[1][1]).toMatchObject({ after: 100 });
    expect(mocks.detail).toHaveBeenCalledTimes(1);
    expect(result.current.state.itemsBehind).toBe(false);
    // A session fact (the run settling) still refreshes the detail page.
    mocks.items.mockResolvedValue({ items: [], through: 101, hasMore: false, policyRevision: 1 });
    act(() =>
      handlers.onEnvelope({
        kind: 'events',
        page: {
          cursor: 'settled-cursor',
          policyRevision: 1,
          hasMore: false,
          events: [{ type: 'run.settled', seq: '102', itemId: 'run:r1', payload: {} }]
        }
      })
    );
    await waitFor(() => expect(mocks.detail).toHaveBeenCalledTimes(2));
  });

  it('replaces the loaded window when policy changes so old grants do not survive', async () => {
    mocks.items.mockResolvedValueOnce({
      items: [item('old-grant', 100)],
      through: 100,
      before: 0,
      hasMore: false,
      policyRevision: 1
    });
    const { result } = renderHook(() => useSessionView('s1'));
    await waitFor(() => expect(result.current.state.status).toBe('ready'));
    let finish!: (value: unknown) => void;
    mocks.items.mockImplementationOnce(() => new Promise((resolve) => (finish = resolve)));
    act(() => stepChanged(101));
    await waitFor(() => expect(mocks.items).toHaveBeenCalledTimes(2));
    mocks.detail.mockResolvedValue(detail(2));
    mocks.items.mockResolvedValueOnce({
      items: [item('new-grant', 101)],
      through: 101,
      before: 0,
      hasMore: false,
      policyRevision: 2
    });
    await act(() => result.current.refresh());
    expect(mocks.items.mock.calls[1][1].signal.aborted).toBe(true);
    await act(async () => finish(stepPage(101)));
    expect(mocks.items.mock.calls[2][1]).toMatchObject({ before: Number.MAX_SAFE_INTEGER });
    expect(result.current.state.items['step-101']).toBeUndefined();
    expect(result.current.state.items['old-grant']).toBeUndefined();
    expect(result.current.state.items['new-grant']).toBeDefined();
  });
});

it('appends an existing input by durable control and uses its receipt revision for the next edit', async () => {
  const { sessionControl } = await import('./sessionApi');
  mocks.detail.mockResolvedValue({ ...detail(), liveRun: { runId: 'live-run' } });
  mocks.items.mockResolvedValue({ items: [], through: 100, hasMore: false, policyRevision: 1 });
  vi.mocked(sessionControl)
    .mockResolvedValueOnce({ ok: true, outcome: 'steered', controlRevision: 1 })
    .mockResolvedValueOnce({ ok: true, outcome: 'edited', controlRevision: 2 });
  const { result } = renderHook(() => useSessionView('s1'));
  await waitFor(() => expect(result.current.state.status).toBe('ready'));
  await act(async () => {
    await result.current.steerQueued('q2');
  });
  expect(sessionControl).toHaveBeenNthCalledWith(
    1,
    's1',
    expect.objectContaining({
      action: 'steer_queued',
      inputId: 'q2',
      targetRunId: 'live-run',
      expectedControlRevision: 0
    })
  );
  await act(async () => {
    await result.current.editQueued('q1', '保留在下一轮');
  });
  expect(sessionControl).toHaveBeenNthCalledWith(
    2,
    's1',
    expect.objectContaining({
      action: 'edit_queued',
      inputId: 'q1',
      text: '保留在下一轮',
      expectedControlRevision: 1
    })
  );
});

it('tracks control receipt revisions across pause, resume, and subsequent queued edits', async () => {
  const { sessionControl } = await import('./sessionApi');
  mocks.items.mockResolvedValue({ items: [], through: 100, hasMore: false, policyRevision: 1 });
  vi.mocked(sessionControl)
    .mockResolvedValueOnce({ ok: true, outcome: 'stopped', controlRevision: 1, stopEpoch: 1 })
    .mockResolvedValueOnce({ ok: true, outcome: 'continued', controlRevision: 2 })
    .mockResolvedValueOnce({ ok: true, outcome: 'edited', controlRevision: 3 });
  const { result } = renderHook(() => useSessionView('s1'));
  await waitFor(() => expect(result.current.state.status).toBe('ready'));
  mocks.detail.mockImplementation(() => new Promise(() => {}));
  await act(async () => {
    await result.current.pause();
    await result.current.resume();
    await result.current.editQueued('q1', '恢复后编辑');
  });
  expect(sessionControl).toHaveBeenNthCalledWith(
    1,
    's1',
    expect.objectContaining({
      action: 'stop',
      scope: 'session',
      expectedControlRevision: 0
    })
  );
  expect(sessionControl).toHaveBeenNthCalledWith(
    2,
    's1',
    expect.objectContaining({
      action: 'continue',
      controlToken: 'continue-owner-s1-1',
      expectedControlRevision: 1
    })
  );
  expect(sessionControl).toHaveBeenNthCalledWith(
    3,
    's1',
    expect.objectContaining({
      action: 'edit_queued',
      inputId: 'q1',
      text: '恢复后编辑',
      expectedControlRevision: 2
    })
  );
});

it('advances control revision from a 409 conflict on resume before retrying', async () => {
  const { sessionControl } = await import('./sessionApi');
  mocks.items.mockResolvedValue({ items: [], through: 100, hasMore: false, policyRevision: 1 });
  vi.mocked(sessionControl)
    .mockRejectedValueOnce(
      new ApiError(409, 'control conflict', {
        error: { code: 'control_revision_conflict', controlRevision: 4 }
      })
    )
    .mockResolvedValueOnce({ ok: true, outcome: 'continued', controlRevision: 5 });
  const { result } = renderHook(() => useSessionView('s1'));
  await waitFor(() => expect(result.current.state.status).toBe('ready'));
  mocks.detail.mockImplementation(() => new Promise(() => {}));
  await act(async () => {
    await result.current.resume();
  });
  expect(result.current.controlError).toBe('control conflict');
  await act(async () => {
    await result.current.resume();
  });
  expect(sessionControl).toHaveBeenNthCalledWith(
    2,
    's1',
    expect.objectContaining({
      action: 'continue',
      controlToken: 'continue-owner-s1-4',
      expectedControlRevision: 4
    })
  );
  expect(result.current.controlError).toBeUndefined();
});

it('does not leak a failed resume error after switching to another session', async () => {
  const { sessionControl } = await import('./sessionApi');
  mocks.detail.mockImplementation(async (sessionId: string) => ({
    ...detail(),
    session: { ...detail().session, id: sessionId }
  }));
  mocks.items.mockResolvedValue({ items: [], through: 100, hasMore: false, policyRevision: 1 });
  let rejectResume!: (reason?: unknown) => void;
  vi.mocked(sessionControl).mockImplementationOnce(
    () =>
      new Promise((_, reject) => {
        rejectResume = reject;
      })
  );
  const { result, rerender } = renderHook(({ id }) => useSessionView(id), {
    initialProps: { id: 's1' }
  });
  await waitFor(() => expect(result.current.state.session?.id).toBe('s1'));
  let pending!: Promise<void>;
  act(() => {
    pending = result.current.resume();
  });
  await waitFor(() => expect(sessionControl).toHaveBeenCalledTimes(1));
  rerender({ id: 's2' });
  await waitFor(() => expect(result.current.state.session?.id).toBe('s2'));
  await act(async () => {
    rejectResume(new Error('旧会话恢复失败'));
    await pending;
  });
  expect(result.current.controlError).toBeUndefined();
});

it('exposes the structured denial code so the page can offer the matching escape hatch', async () => {
  mocks.items.mockResolvedValue({ items: [], through: 100, hasMore: false, policyRevision: 1 });
  mocks.detail.mockRejectedValue(
    new ApiError(403, 'forbidden', { error: { code: 'project_archived' } })
  );
  const { result } = renderHook(() => useSessionView('s1'));
  await waitFor(() => expect(result.current.state.connection).toBe('revoked'));
  expect(result.current.loadDenied).toEqual({ status: 403, code: 'project_archived' });
  expect(result.current.state.status).toBe('error');
  // A later authorized snapshot clears the denial.
  mocks.detail.mockResolvedValue(detail());
  await act(async () => {
    await result.current.refresh();
  });
  expect(result.current.loadDenied).toBeUndefined();
  expect(result.current.state.status).toBe('ready');
});

it('ends a hung load with a visible timeout failure instead of an endless opening spinner', async () => {
  vi.useFakeTimers();
  mocks.detail.mockImplementation(() => new Promise(() => {}));
  mocks.items.mockImplementation(() => new Promise(() => {}));
  const { result } = renderHook(() => useSessionView('s1'));
  expect(result.current.state.status).toBe('loading');
  await act(async () => {
    vi.advanceTimersByTime(20000);
  });
  expect(result.current.state.status).toBe('error');
  expect(result.current.state.error).toContain('超时');
  expect(result.current.state.connection).toBe('offline');
});
