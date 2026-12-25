import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import type { ReactNode } from 'react';
import { MemoryRouter } from 'react-router-dom';
import { afterEach, describe, expect, it, vi } from 'vitest';
import SessionMonitorPage from './SessionMonitorPage';

const apiGet = vi.hoisted(() => vi.fn());

vi.mock('@keeco/shared/api', () => {
  class ApiError extends Error {
    status: number;
    constructor(status: number, message: string) {
      super(message);
      this.status = status;
    }
  }
  return { apiGet, ApiError };
});

const session = {
  id: 'session-1',
  title: '核对发布说明',
  ownerId: 'owner-1',
  ownerType: 'human',
  ownerName: '林晓',
  ownerEmail: null,
  lifecycle: 'open',
  status: 'running',
  runId: 'run-1',
  createdAt: '2026-11-05T01:42:18.000Z',
  updatedAt: '2026-11-05T01:43:07.000Z',
  requestCount: 2
};

function events(contentAccess: boolean, status = 'running') {
  return {
    title: '核对发布说明',
    cursor: 'cursor-1',
    reset: false,
    contentAccess,
    session: { ...session, status },
    events: [
      {
        seq: '1',
        type: 'input.accepted',
        at: '2026-11-05T01:42:18.000Z',
        runId: 'run-1',
        note: 'PRIVATE_BODY',
        requests: []
      },
      {
        seq: '2',
        type: 'call.updated',
        at: '2026-11-05T01:42:19.000Z',
        runId: 'run-1',
        kind: 'model',
        name: 'Qwen Plus',
        status: 'succeeded',
        note: 'FIRST_OUTPUT',
        requests: ['attempt:one'],
        requestFacts: [
          { id: 'attempt:one', model: 'Qwen Plus', input: null, output: null, status: 'succeeded' }
        ]
      },
      {
        seq: '3',
        type: 'call.updated',
        at: '2026-11-05T01:43:05.000Z',
        runId: 'run-2',
        kind: 'model',
        status: 'succeeded',
        note: 'SECOND_OUTPUT',
        requests: ['attempt:two'],
        requestFacts: [
          { id: 'attempt:two', model: 'DeepSeek', input: 1, output: 1, status: 'succeeded' }
        ]
      }
    ]
  };
}

function renderPage(entry: string) {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  function Wrap({ children }: { children: ReactNode }) {
    return (
      <QueryClientProvider client={client}>
        <MemoryRouter initialEntries={[entry]}>{children}</MemoryRouter>
      </QueryClientProvider>
    );
  }
  return render(<SessionMonitorPage />, { wrapper: Wrap });
}

afterEach(() => {
  cleanup();
  apiGet.mockReset();
});

describe('session monitor continuity', () => {
  it('opens the continuous detail from the unified session list', async () => {
    apiGet.mockImplementation((url: string) =>
      String(url).includes('/events')
        ? Promise.resolve(events(true))
        : Promise.resolve({ sessions: [session], total: 1 })
    );
    renderPage('/tenant/session-monitor?tid=tenant-a');
    fireEvent.click(await screen.findByRole('link', { name: '核对发布说明' }));
    expect(await screen.findByRole('heading', { name: '核对发布说明' })).toBeTruthy();
    expect(screen.getByText('Qwen Plus')).toBeTruthy();
    expect(screen.getByText('DeepSeek')).toBeTruthy();
    expect(screen.getByText('用户输入')).toBeTruthy();
    expect(screen.getByText('正文已授权')).toBeTruthy();
    expect(screen.getByText('2 轮运行 · 2 个模型请求')).toBeTruthy();
    expect(
      screen.getByRole('region', { name: '第 1 轮' }).querySelector('header')?.textContent
    ).toContain('执行中');
    expect(
      screen.getByRole('region', { name: '第 2 轮' }).querySelector('header')?.textContent
    ).not.toContain('成功');
  });

  it('hides body text when the session content is not readable', async () => {
    apiGet.mockResolvedValue(events(false));
    renderPage('/tenant/session-monitor?tid=tenant-a&session=session-1');
    expect(await screen.findByText('正文未授权')).toBeTruthy();
    expect(screen.queryByText('PRIVATE_BODY')).toBeNull();
    expect(screen.queryByText('FIRST_OUTPUT')).toBeNull();
    expect(
      screen.getAllByText('无权查看内容。不会因可见会话元数据而获取载荷。').length
    ).toBeGreaterThan(0);
  });

  it('keeps the last reading and offers retry when refresh fails', async () => {
    let reads = 0;
    apiGet.mockImplementation(() => {
      reads += 1;
      if (reads === 1) return Promise.resolve(events(true));
      return Promise.reject(new Error('网络中断'));
    });
    renderPage('/tenant/session-monitor?tid=tenant-a&session=session-1');
    expect(await screen.findByText('FIRST_OUTPUT')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: '刷新' }));
    expect(await screen.findByText(/网络中断/)).toBeTruthy();
    expect(screen.getByText('FIRST_OUTPUT')).toBeTruthy();
    expect(screen.getByText(/不重新执行模型或工具/)).toBeTruthy();
    await waitFor(() => expect(screen.getByRole('button', { name: '重试读取' })).toBeTruthy());
  });

  it('states that cancellation is not confirmed', async () => {
    apiGet.mockResolvedValue(events(true, 'canceling'));
    renderPage('/tenant/session-monitor?tid=tenant-a&session=session-1');
    expect(await screen.findByText('取消请求已发送，尚未收到执行停止确认。')).toBeTruthy();
    expect(screen.getByText('对端操作可能仍在执行，不能显示为已取消。')).toBeTruthy();
    expect(screen.queryByText('已取消')).toBeNull();
  });

  it('names a service-owned session instead of its raw owner type', async () => {
    apiGet.mockResolvedValue({
      ...events(true),
      session: { ...session, ownerType: 'service', ownerName: null, ownerEmail: null }
    });
    renderPage('/tenant/session-monitor?tid=tenant-a&session=session-1');
    fireEvent.click(await screen.findByText('会话时间与标识'));
    expect(await screen.findByText('服务账号')).toBeTruthy();
    expect(screen.queryByText('service')).toBeNull();
  });

  it('names an unknown session lifecycle and approval codes in Chinese', async () => {
    apiGet.mockImplementation((url: string) =>
      String(url).includes('/authorizations')
        ? Promise.resolve({
            authorizations: [
              {
                runId: 'run-1',
                callId: 'call-1',
                tool: 'files.write',
                status: 'pending',
                reason: 'some_future_reason',
                requestedAt: '2026-11-05T01:42:18.000Z',
                expiresAt: null,
                decidedAt: null,
                decidedBy: 'some_future_decider',
                decidedByName: null,
                sideEffect: 'unknown-effect',
                mode: 'some_future_mode',
                source: 'runtime'
              }
            ],
            total: 1
          })
        : Promise.resolve({
            ...events(true),
            session: { ...session, lifecycle: 'tombstoned' }
          })
    );
    renderPage(
      '/tenant/session-monitor?tid=tenant-a&session=session-1&view=authorizations&approvalRun=run-1&approvalCall=call-1'
    );
    expect(await screen.findByText('已删除')).toBeTruthy();
    expect(screen.queryByText('tombstoned')).toBeNull();
    expect((await screen.findAllByText('其他授权原因')).length).toBeGreaterThan(0);
    expect(screen.getByText('其他授权策略')).toBeTruthy();
    expect(screen.getAllByText('其他决定人').length).toBeGreaterThan(0);
    expect(screen.queryByText(/some_future/)).toBeNull();
  });

  it('names the on_risk approval mode instead of its raw code', async () => {
    apiGet.mockImplementation((url: string) =>
      String(url).includes('/authorizations')
        ? Promise.resolve({
            authorizations: [
              {
                runId: 'run-1',
                callId: 'call-1',
                tool: 'files.write',
                status: 'pending',
                reason: 'operation-confirmation',
                requestedAt: '2026-11-05T01:42:18.000Z',
                expiresAt: null,
                decidedAt: null,
                decidedBy: null,
                decidedByName: null,
                sideEffect: 'idempotent',
                mode: 'on_risk',
                source: 'runtime'
              }
            ],
            total: 1
          })
        : Promise.resolve(events(true))
    );
    renderPage(
      '/tenant/session-monitor?tid=tenant-a&session=session-1&view=authorizations&approvalRun=run-1&approvalCall=call-1'
    );
    expect(await screen.findByText('自动审查')).toBeTruthy();
    expect(screen.queryByText('on_risk')).toBeNull();
  });

  it('names policy and system deciders instead of their raw audit codes', async () => {
    const decided = [
      ['policy:recheck:3', '授权策略复核'],
      ['policy:tool-review:2:digest:decision', '风险审查放行'],
      ['policy:denied:TOOL_INPUT_CHANGED', '策略拒绝'],
      ['expired', '已过期'],
      ['terminal-run', '运行已结束'],
      ['external-call-closed', '外部调用已关闭'],
      ['peer:device-1:grant:grant-1', '对端设备授权']
    ] as const;
    apiGet.mockImplementation((url: string) =>
      String(url).includes('/authorizations')
        ? Promise.resolve({
            authorizations: decided.map(([decidedBy], index) => ({
              runId: 'run-1',
              callId: `call-${index}`,
              tool: 'files.write',
              status: 'approved',
              reason: 'operation-confirmation',
              requestedAt: '2026-11-05T01:42:18.000Z',
              expiresAt: null,
              decidedAt: '2026-11-05T01:42:20.000Z',
              decidedBy,
              decidedByName: null,
              sideEffect: 'idempotent',
              mode: 'on_risk',
              source: 'runtime'
            })),
            total: decided.length
          })
        : Promise.resolve(events(true))
    );
    renderPage(
      '/tenant/session-monitor?tid=tenant-a&session=session-1&view=authorizations&approvalRun=run-1&approvalCall=call-0'
    );
    for (const [, label] of decided) {
      expect((await screen.findAllByText(label)).length).toBeGreaterThan(0);
    }
    expect(
      screen.queryByText(/policy:|terminal-run|external-call-closed|expired|peer:/)
    ).toBeNull();
  });
});
