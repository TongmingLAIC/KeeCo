import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import {
  ContextStatisticsContent,
  SessionContextStatistics,
  contextShares
} from './SessionContextStatistics';
import type {
  ModelContextStatistics,
  SessionContextStatistics as Statistics
} from '@keeco/contracts';

const api = vi.hoisted(() => ({ getSessionContextStatistics: vi.fn() }));
vi.mock('./SessionAccess', () => ({ useSessionApi: () => api }));
const statistics: ModelContextStatistics = {
  version: 1,
  precision: 'estimate',
  method: 'utf8-json-bytes',
  unmeasuredMedia: false,
  categories: { messages: 60, systemTools: 20, mcpTools: 10, skills: 5, systemPrompt: 4, other: 1 }
};
const data: Statistics = {
  latest: { modelName: 'Configured model', observedAt: null, inputTokens: 1000, statistics },
  cache: {
    precision: 'reported',
    eligibleCalls: 3,
    reportedCalls: 2,
    inputTokens: 1000,
    readTokens: 100,
    hitRate: 0.1
  }
};
beforeEach(() => {
  api.getSessionContextStatistics.mockReset();
  api.getSessionContextStatistics.mockResolvedValue(data);
});

describe('session context panel', () => {
  it('shows the cache coverage next to the hit rate heading and omits the detailed captions', () => {
    render(<ContextStatisticsContent data={data} />);
    expect(screen.getByText('估算')).toBeTruthy();
    const cacheBasis = screen.getByText('按2/3');
    expect(cacheBasis.previousElementSibling?.textContent).toBe('平均缓存命中率');
    expect(screen.getByText('60%')).toBeTruthy();
    expect(screen.queryByText(/最近一次已结束的请求|按实际发送的文本|次调用有缓存数据/)).toBeNull();
    expect(screen.queryByText(/上下文容量/)).toBeNull();
    expect(
      contextShares({
        ...statistics,
        categories: {
          messages: 1,
          systemTools: 1,
          mcpTools: 1,
          skills: 0,
          systemPrompt: 0,
          other: 0
        }
      }).reduce((sum, row) => sum + row.tenths, 0)
    ).toBe(1000);
  });

  it('shows missing data without inventing zero hits or historical classifications', () => {
    render(
      <ContextStatisticsContent
        data={{
          latest: { ...data.latest!, statistics: null },
          cache: { ...data.cache, reportedCalls: 0, inputTokens: 0, readTokens: 0, hitRate: null }
        }}
      />
    );
    expect(screen.getByText('暂无数据')).toBeTruthy();
    expect(screen.getByText(/后续请求会自动记录/)).toBeTruthy();
    expect(screen.queryByText('0%')).toBeNull();
    expect(document.querySelector('.sess-context-cache-meter')).toBeNull();
  });

  it('ranks tones by share and folds sub-3% categories into other', () => {
    render(
      <ContextStatisticsContent
        data={{
          ...data,
          latest: {
            ...data.latest!,
            statistics: {
              ...statistics,
              categories: {
                messages: 970,
                systemTools: 0,
                mcpTools: 0,
                skills: 20,
                systemPrompt: 0,
                other: 10
              }
            }
          }
        }}
      />
    );
    const segments = Array.from(document.querySelector('.sess-context-bar')!.children).map(
      (segment) => segment.className
    );
    expect(segments).toEqual(['sess-context-tone-1', 'sess-context-tone-2']);
    const legend = document.querySelector('.sess-context-categories')!;
    expect(
      Array.from(legend.querySelectorAll('.sess-context-dot')).map((dot) => dot.className)
    ).toEqual(['sess-context-dot sess-context-tone-1', 'sess-context-dot sess-context-tone-2']);
    expect(screen.getByText('97%')).toBeTruthy();
    expect(screen.getByText('3%')).toBeTruthy();
    expect(screen.queryByText('技能')).toBeNull();
    expect(screen.queryByText('2%')).toBeNull();
  });

  it('shows the used part of the model window and the still unused remainder', () => {
    render(
      <ContextStatisticsContent
        data={{
          ...data,
          latest: {
            ...data.latest!,
            inputTokens: 12700,
            statistics: { ...statistics, contextWindowTokens: 128000 }
          }
        }}
      />
    );
    expect(screen.getByText('12.7k / 128k')).toBeTruthy();
    expect(screen.getByText('9.9%')).toBeTruthy();
    expect(screen.getByText('未占用')).toBeTruthy();
    expect(screen.getByText('90.1%')).toBeTruthy();
    const segments = Array.from(document.querySelector('.sess-context-bar')!.children);
    expect(segments.at(-1)?.classList.contains('sess-context-free')).toBe(true);
    // Every category is now a share of the window, so the used and unused rows close at 100%.
    const shares = Array.from(
      document.querySelectorAll('.sess-context-categories dd')
    ).map((value) => Number.parseFloat(value.textContent!.replace('%', '')));
    expect(shares.reduce((total, share) => total + share, 0)).toBeCloseTo(100, 0);
  });

  it('marks a zero hit rate with an outlined empty meter slot', () => {
    render(<ContextStatisticsContent data={{ ...data, cache: { ...data.cache, hitRate: 0 } }} />);
    const meter = document.querySelector('.sess-context-cache-meter');
    expect(meter?.classList.contains('sess-context-cache-meter-zero')).toBe(true);
    expect(meter?.querySelector<HTMLElement>('.sess-context-cache-meter-fill')?.style.width).toBe(
      '0%'
    );
    expect(screen.getByText('0%')).toBeTruthy();
  });

  it('explains when statistics become available on a new draft without fetching', async () => {
    const view = render(<SessionContextStatistics sessionId={undefined} />);
    fireEvent.click(screen.getByRole('button', { name: '上下文统计' }));
    expect(await screen.findByText('完成一次模型请求后，即可查看上下文构成。')).toBeTruthy();
    expect(api.getSessionContextStatistics).not.toHaveBeenCalled();
    view.rerender(<SessionContextStatistics sessionId="s1" />);
    expect(await screen.findByText('60%')).toBeTruthy();
    expect(api.getSessionContextStatistics).toHaveBeenCalledWith('s1', expect.any(AbortSignal));
  });

  it('loads only when opened, retries failures, closes with Escape and returns focus', async () => {
    api.getSessionContextStatistics.mockRejectedValueOnce(new Error('offline'));
    render(<SessionContextStatistics sessionId="s1" />);
    expect(api.getSessionContextStatistics).not.toHaveBeenCalled();
    const trigger = screen.getByRole('button', { name: '上下文统计' });
    expect(trigger.classList.contains('ant-btn-icon-only')).toBe(true);
    fireEvent.click(trigger);
    const dialog = await screen.findByRole('dialog', { name: '上下文统计' });
    expect(await within(dialog).findByRole('alert')).toBeTruthy();
    fireEvent.click(within(dialog).getByRole('button', { name: '重试' }));
    expect(await within(dialog).findByText('按2/3')).toBeTruthy();
    fireEvent.keyDown(dialog, { key: 'Escape' });
    await waitFor(() => expect(trigger.getAttribute('aria-expanded')).toBe('false'));
    expect(document.activeElement).toBe(trigger);
  });

  it('does not expose the previous session data while a different session loads', async () => {
    const view = render(<SessionContextStatistics sessionId="s1" />);
    fireEvent.click(screen.getByRole('button', { name: '上下文统计' }));
    expect(await screen.findByText('按2/3')).toBeTruthy();
    api.getSessionContextStatistics.mockImplementation(() => new Promise(() => {}));
    view.rerender(<SessionContextStatistics sessionId="s2" />);
    expect(screen.queryByText('按2/3')).toBeNull();
    expect(screen.getByRole('status')).toBeTruthy();
  });
});
