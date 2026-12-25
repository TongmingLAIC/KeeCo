import type { ModelRoutingRecord } from '@keeco/contracts';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { afterEach, expect, it, vi } from 'vitest';
import { apiQuery } from '@keeco/shared/api/client';
import { ModelRoutingRecords } from './ModelRoutingRecords';

vi.mock('@keeco/shared/api/client', () => ({ apiQuery: vi.fn() }));
afterEach(() => {
  cleanup();
  vi.resetAllMocks();
});

function mount() {
  return render(
    <MemoryRouter>
      <QueryClientProvider
        client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}
      >
        <ModelRoutingRecords subjectId="record-owner" />
      </QueryClientProvider>
    </MemoryRouter>
  );
}

// Deterministic receipt fixture: these values are test evidence, not live provider pricing.
const record: ModelRoutingRecord = {
  mode: 'observe',
  selected: {
    key: 'candidate',
    reason: 'cost',
    estimatedCostMicros: 2000,
    receipt: { id: 'model.role-cost', version: '1', elapsedMs: 0 }
  },
  applied: {
    key: 'baseline',
    reason: 'explicit',
    estimatedCostMicros: 5000,
    receipt: { id: 'model.role-cost', version: '1', elapsedMs: 0 }
  },
  createdAt: '2026-11-28T05:00:00.000Z',
  snapshot: {
    settingsRevision: 7,
    defaultKey: 'baseline',
    modelNames: { baseline: 'Default at decision time', candidate: 'Candidate at decision time' },
    role: 'main',
    minimumSavingsRatio: 0.15,
    inputTokens: 160,
    outputTokens: 4096,
    inputEstimateMethod: 'utf8-bytes',
    currency: 'CNY',
    defaultEstimatedCostMicros: 5000,
    orderedKeys: ['candidate', 'retired-candidate'],
    requiredCapabilities: ['tools'],
    candidates: [
      {
        key: 'baseline',
        capabilities: ['tools'],
        contextWindowTokens: 32000,
        maxOutputTokens: 8192
      },
      {
        key: 'candidate',
        capabilities: ['tools'],
        contextWindowTokens: 16000,
        maxOutputTokens: 4096
      }
    ]
  }
};

it('shows the persisted recommendation, adoption, costs and decision inputs without current catalog lookup', async () => {
  vi.mocked(apiQuery).mockResolvedValue({ records: [record] });
  mount();
  fireEvent.click(await screen.findByText('2026-11-28 13:00:00'));
  expect(screen.getByText('仅观察模式记录建议，任务仍采用默认模型。')).toBeTruthy();
  expect(screen.getByText('默认模型').nextElementSibling?.textContent).toBe(
    'Default at decision time'
  );
  expect(screen.getByText('建议模型').nextElementSibling?.textContent).toBe(
    'Candidate at decision time'
  );
  expect(screen.getByText('采用模型').nextElementSibling?.textContent).toBe(
    'Default at decision time'
  );
  expect(screen.getByText('建议模型估算费用').nextElementSibling?.textContent).toBe('0.002 CNY');
  expect(screen.getByText('采用模型估算费用').nextElementSibling?.textContent).toBe('0.005 CNY');
  expect(screen.getByText('配置版本').nextElementSibling?.textContent).toBe('7');
  expect(screen.getByText('节省阈值').nextElementSibling?.textContent).toBe('15%');
  expect(screen.getByText('0 毫秒')).toBeTruthy();
  expect(screen.getByText('按 UTF-8 字节数估算，并非实际 token 用量。')).toBeTruthy();
  expect(screen.getByText(/retired-candidate/).textContent).toContain('本次未进入路由检查');
  expect(screen.getByText('以下为当时送入路由检查的模型，不代表全部通过检查。')).toBeTruthy();
  expect(apiQuery).toHaveBeenCalledTimes(1);
  expect(apiQuery).toHaveBeenCalledWith(
    '/api/self/v1/models/routing/records',
    expect.objectContaining({ signal: expect.any(AbortSignal) })
  );
});

it('does not fabricate historical defaults, names, currency, configuration or unknown reasons', async () => {
  vi.mocked(apiQuery).mockResolvedValue({
    records: [
      {
        mode: 'auto',
        selected: {
          key: 'historical-id',
          reason: 'future-reason',
          estimatedCostMicros: 0,
          receipt: { id: 'custom-policy', version: '2' }
        },
        applied: { key: 'historical-id', reason: 'future-reason', estimatedCostMicros: 0 },
        createdAt: record.createdAt
      }
    ]
  });
  mount();
  fireEvent.click(await screen.findByText('2026-11-28 13:00:00'));
  expect(screen.getByText('默认模型').nextElementSibling?.textContent).toBe('未记录');
  expect(screen.getByText('采用模型').nextElementSibling?.textContent).toBe('historical-id');
  expect(screen.getByText('建议模型估算费用').nextElementSibling?.textContent).toBe('币种未记录');
  expect(screen.getAllByText('未识别的原因（future-reason）').length).toBeGreaterThan(0);
  expect(
    screen.getByText('此历史记录没有完整决策快照。未记录的信息不会用当前模型或配置补全。')
  ).toBeTruthy();
  expect(screen.queryByText('配置版本')).toBeNull();
  expect(screen.queryByRole('region', { name: '决策输入' })).toBeNull();
  expect(screen.queryByText('按路由策略')).toBeNull();
});

it('names unknown routing modes, strategies and roles in Chinese instead of leaking raw codes', async () => {
  vi.mocked(apiQuery).mockResolvedValue({
    records: [
      {
        ...record,
        mode: 'off',
        selected: {
          ...record.selected,
          receipt: { id: 'custom-policy', version: '2' }
        },
        snapshot: { ...record.snapshot!, role: 'future_role' }
      },
      {
        ...record,
        mode: 'future_mode',
        createdAt: '2026-11-28T06:00:00.000Z'
      }
    ]
  });
  mount();
  fireEvent.click(await screen.findByText('2026-11-28 13:00:00'));
  const first = document.body.textContent ?? '';
  expect(first).toContain('关闭');
  expect(first).toContain('其他策略');
  expect(first).toContain('其他角色');
  expect(first).not.toContain('future_role');
  fireEvent.click(screen.getByText('2026-11-28 14:00:00'));
  const second = document.body.textContent ?? '';
  expect(second).toContain('其他模式');
  expect(second).not.toContain('future_mode');
});

it('keeps a known zero cost and renders an empty history without demonstration records', async () => {
  vi.mocked(apiQuery)
    .mockResolvedValueOnce({
      records: [{ ...record, selected: { ...record.selected, estimatedCostMicros: 0 } }]
    })
    .mockResolvedValueOnce({ records: [] });
  mount();
  fireEvent.click(await screen.findByText('2026-11-28 13:00:00'));
  expect(screen.getByText('建议模型估算费用').nextElementSibling?.textContent).toBe('0 CNY');
  fireEvent.click(screen.getByRole('button', { name: '刷新' }));
  expect(await screen.findByText('暂无路由记录')).toBeTruthy();
  expect(screen.queryByText('2026-11-28 13:00:00')).toBeNull();
});

it('reports a failed history read and retries without replacing it with an empty result', async () => {
  vi.mocked(apiQuery)
    .mockRejectedValueOnce(new Error('offline'))
    .mockResolvedValueOnce({ records: [] });
  mount();
  expect(await screen.findByText('路由记录读取失败')).toBeTruthy();
  expect(screen.queryByText('暂无路由记录')).toBeNull();
  fireEvent.click(screen.getByRole('button', { name: '重试' }));
  await waitFor(() => expect(screen.getByText('暂无路由记录')).toBeTruthy());
});
