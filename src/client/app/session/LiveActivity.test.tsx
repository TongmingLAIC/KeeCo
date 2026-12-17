import { act, cleanup, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { TurnLiveStatus, elapsedLabel, liveTaskStatus, turnRuntimeInfo } from './LiveActivity';
import { initialSessionViewState } from './sessionReducer';
import type { SessionItemView } from './types';

afterEach(() => {
  cleanup();
  vi.useRealTimers();
});

const call = (payload: unknown): SessionItemView => ({
  itemId: 'c',
  sessionId: 's',
  kind: 'call',
  parentItemId: null,
  revision: 1,
  throughCursor: 'c',
  audience: 'members',
  payload
});

describe('live status', () => {
  it('pauses the clock while waiting for a service connection', () => {
    const view = render(
      <TurnLiveStatus live={{ kind: 'connection' }} state={initialSessionViewState} items={[]} />
    );
    expect(screen.getByRole('status').textContent).toBe('等待你连接服务');
    expect(document.querySelector('.sess-live')?.getAttribute('aria-busy')).toBeNull();
    expect(document.querySelector('.sess-live-elapsed')).toBeNull();
    view.rerender(
      <TurnLiveStatus live={{ kind: 'running' }} state={initialSessionViewState} items={[]} />
    );
    expect(screen.getByRole('status').textContent).toBe('运行中');
    expect(screen.getByRole('status').className).toBe('sess-sr-only');
    expect(document.querySelector('.sess-live-elapsed')).not.toBeNull();
  });
  it('keeps enterprise marks attached to the actual model instead of an earlier model', () => {
    const items = [
      call({
        runId: 'r',
        kind: 'model',
        modelName: '企业模型',
        enterpriseProvided: true,
        modelOrigin: 'cloud-enterprise'
      })
    ];
    expect(turnRuntimeInfo(items, ['r'])).toMatchObject({
      modelName: '企业模型',
      enterpriseProvided: true,
      modelOrigin: 'cloud-enterprise'
    });
    items.push(call({ runId: 'r', kind: 'model', modelName: '个人模型' }));
    expect(turnRuntimeInfo(items, ['r'])).toMatchObject({
      modelName: '个人模型',
      enterpriseProvided: false
    });
    expect(turnRuntimeInfo(items, ['r']).modelOrigin).toBeUndefined();
    items.push(
      call({ runId: 'r', kind: 'model', modelName: '云端个人模型', modelOrigin: 'cloud-personal' })
    );
    expect(turnRuntimeInfo(items, ['r']).modelOrigin).toBe('cloud-personal');
    expect(turnRuntimeInfo(items, ['other']).enterpriseProvided).toBe(false);
  });
  it('formats elapsed time compactly', () => {
    expect(elapsedLabel(-5)).toBe('0 秒');
    expect(elapsedLabel(42_900)).toBe('42 秒');
    expect(elapsedLabel(65_000)).toBe('1 分 05 秒');
    expect(elapsedLabel(3_725_000)).toBe('1 小时 02 分');
  });
  it('treats an active tool as running and an approval as waiting', () => {
    expect(liveTaskStatus({ kind: 'tool', itemId: 'c' })).toBe('running');
    expect(liveTaskStatus({ kind: 'approval', item: call({ tool: 'files.write' }) })).toBe(
      'waiting'
    );
  });
  it('shows the actual model and sums only model receipts from this turn', () => {
    const receipt = (
      runId: string,
      modelName: string,
      promptTokens: number,
      completionTokens: number
    ) =>
      call({
        runId,
        kind: 'model',
        modelName,
        tool: 'provider-route',
        detail: JSON.stringify({
          usage: { promptTokens, completionTokens, totalTokens: promptTokens + completionTokens }
        })
      });
    render(
      <TurnLiveStatus
        live={{ kind: 'running' }}
        state={initialSessionViewState}
        runIds={['current']}
        items={[
          receipt('previous', 'old-model', 9000, 1000),
          receipt('current', 'DeepSeek-V3', 1000, 100),
          receipt('current', 'DeepSeek-V3', 234, 134),
          call({
            runId: 'current',
            kind: 'tool',
            receipt: { usage: { promptTokens: 500, completionTokens: 500 } }
          })
        ]}
      />
    );
    expect(screen.getByText('DeepSeek-V3')).toBeTruthy();
    expect(screen.getByLabelText('输入 1,234 tokens').textContent).toBe('↑ 1,234');
    expect(screen.getByLabelText('输出 234 tokens').textContent).toBe('↓ 234');
    expect(document.body.textContent).not.toContain('provider-route');
    expect(document.body.textContent).not.toContain('old-model');
  });
  it('keeps missing usage unknown and preserves reported zeroes', () => {
    const receipt = (usage: unknown) => call({ runId: 'r', kind: 'model', receipt: { usage } });
    expect(turnRuntimeInfo([receipt({ totalTokens: 100 })], ['r'])).toMatchObject({
      inputTokens: undefined,
      outputTokens: undefined
    });
    expect(
      turnRuntimeInfo(
        [
          receipt({ promptTokens: 0, completionTokens: 0 }),
          receipt({ promptTokens: -1, completionTokens: Number.NaN }),
          receipt({ promptTokens: 120, completionTokens: Infinity })
        ],
        ['r']
      )
    ).toMatchObject({ inputTokens: 120, outputTokens: 0 });
  });
  it('recovers usage from saved receipts and legacy detail without a model name', () => {
    const detail = JSON.stringify({
      kind: 'model',
      usage: { promptTokens: 64, completionTokens: 0 }
    });
    expect(turnRuntimeInfo([call({ runId: 'r', receipt: detail })], ['r'])).toMatchObject({
      inputTokens: 64,
      outputTokens: 0
    });
    expect(
      turnRuntimeInfo([call({ runId: 'r', receipt: 'unavailable', detail })], ['r'])
    ).toMatchObject({
      inputTokens: 64,
      outputTokens: 0
    });
  });
  it('counts up from when the user asked', () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-10-04T00:00:10Z'));
    render(
      <TurnLiveStatus
        live={{ kind: 'running' }}
        startedAt={Date.parse('2026-10-04T00:00:00Z')}
        state={initialSessionViewState}
        items={[]}
      />
    );
    expect(document.querySelector('.sess-live-label')).toBeNull();
    expect(document.querySelector('.sess-live-elapsed')?.textContent).toBe('10 秒');
    act(() => {
      vi.advanceTimersByTime(2000);
    });
    expect(document.querySelector('.sess-live-elapsed')?.textContent).toBe('12 秒');
  });
});
