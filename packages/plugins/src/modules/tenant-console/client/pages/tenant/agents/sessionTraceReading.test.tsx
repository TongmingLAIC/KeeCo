import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { MonitorEvent } from './sessionMonitorEvents';
import { SessionTraceReading } from './sessionTraceReading';

const events: MonitorEvent[] = [
  {
    seq: '1',
    type: 'input.accepted',
    at: '2026-11-05T01:42:18.000Z',
    runId: 'run-1',
    note: '整理发布说明',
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
    note: 'PRIVATE_BODY',
    requests: ['attempt:one'],
    requestFacts: [
      { id: 'attempt:one', model: 'Qwen Plus', input: null, output: null, status: 'succeeded' }
    ]
  },
  {
    seq: '3',
    type: 'call.updated',
    at: '2026-11-05T01:42:20.000Z',
    runId: 'run-1',
    kind: 'tool',
    name: '读取代码变更',
    approval: 'pending',
    callId: 'call-1',
    note: '向指定客户记录写入跟进内容',
    requests: []
  },
  {
    seq: '4',
    type: 'call.updated',
    at: '2026-11-05T01:43:05.000Z',
    runId: 'run-2',
    kind: 'model',
    status: 'failed',
    note: 'SECOND_BODY',
    requests: ['attempt:two', 'attempt:two:recovery:1'],
    requestFacts: [
      { id: 'attempt:two', model: 'DeepSeek', input: 3, output: 4, status: 'failed' },
      { id: 'attempt:two:recovery:1', model: null, input: null, output: null, status: 'failed' }
    ]
  }
];

afterEach(() => cleanup());

describe('session continuous reading', () => {
  it('chains model requests of one session and shows source and model', () => {
    render(
      <SessionTraceReading
        events={events}
        contentAccess
        runOrder={['run-1', 'run-2']}
        onAuthorization={vi.fn()}
      />
    );
    const models = screen.getAllByText('Qwen Plus');
    expect(models.length).toBeGreaterThan(0);
    expect(screen.getByText('DeepSeek')).toBeTruthy();
    expect(screen.getByText('用户输入')).toBeTruthy();
    expect(screen.getByText('工具结果 · 读取代码变更')).toBeTruthy();
    expect(screen.getByText('同一次模型调用的恢复记录')).toBeTruthy();
    expect(screen.getByText('未记录')).toBeTruthy();
    expect(screen.getByText('已显示 2 轮运行 · 3 个模型请求')).toBeTruthy();
    expect(screen.getByText('计量未齐，不计算会话合计')).toBeTruthy();
    expect(screen.getByText('PRIVATE_BODY')).toBeTruthy();
    expect(document.querySelector('.session-trace-pair')).toBeTruthy();
  });

  it('keeps the reading layout when the content area is narrow and the body cannot be read', () => {
    render(
      <div style={{ width: 280 }}>
        <SessionTraceReading events={events} contentAccess={false} runOrder={['run-1', 'run-2']} />
      </div>
    );
    expect(screen.queryByText('PRIVATE_BODY')).toBeNull();
    expect(screen.queryByText('SECOND_BODY')).toBeNull();
    expect(screen.queryByText('整理发布说明')).toBeNull();
    expect(
      screen.getAllByText('无权查看内容。不会因可见会话元数据而获取载荷。').length
    ).toBeGreaterThan(0);
    expect(document.querySelector('.session-trace-scroll')).toBeTruthy();
    expect(document.querySelectorAll('.session-trace-pair').length).toBeGreaterThan(1);
  });

  it('shows cancellation that is not yet confirmed', () => {
    render(<SessionTraceReading events={events} contentAccess canceling />);
    expect(screen.getByText('取消请求已发送，尚未收到执行停止确认。')).toBeTruthy();
    expect(screen.getByText('对端操作可能仍在执行，不能显示为已取消。')).toBeTruthy();
    expect(screen.getByText('尚未确认')).toBeTruthy();
    expect(screen.queryByText('已取消')).toBeNull();
  });

  it('keeps the last reading when refresh fails', () => {
    const retry = vi.fn();
    render(
      <SessionTraceReading
        events={events}
        contentAccess
        refreshError="网络中断"
        lastRead="2026-11-05T01:43:07.000Z"
        onRetry={retry}
      />
    );
    expect(screen.getByText('PRIVATE_BODY')).toBeTruthy();
    expect(screen.getByText(/以下仍为上次成功读取的记录/)).toBeTruthy();
    expect(screen.getByText(/刷新只读取记录，不重新执行模型或工具/)).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: '重试读取' }));
    expect(retry).toHaveBeenCalledOnce();
  });

  it('localizes a model request status instead of leaking the trace code', () => {
    // request_traces.status is GatewayTraceStatus; the session trace names each
    // model request from fact.status. started/truncated/refused must not leak.
    render(
      <SessionTraceReading
        events={[
          {
            seq: '1',
            type: 'call.updated',
            runId: 'run-1',
            kind: 'model',
            name: 'Qwen Plus',
            status: 'succeeded',
            requests: ['attempt:one'],
            requestFacts: [
              { id: 'attempt:one', model: 'Qwen Plus', input: 1, output: 2, status: 'truncated' }
            ]
          }
        ]}
        contentAccess
        runOrder={['run-1']}
      />
    );
    expect(screen.queryByText('truncated')).toBeNull();
    expect(screen.getByText('输出被截断')).toBeTruthy();
  });

  it('opens the tool authorization record from the same reading', () => {
    const open = vi.fn();
    render(<SessionTraceReading events={events} contentAccess onAuthorization={open} />);
    expect(screen.getByText('未开始执行；等待时长不作为工具执行耗时。')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: '查看工具授权' }));
    expect(open).toHaveBeenCalledWith('run-1', 'call-1');
  });
});
