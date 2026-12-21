import {
  mobileAccessRecord,
  mobileDeviceActions,
  mobileTrackedActions
} from '@keeco/contracts/mobile-device';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { afterEach, expect, it, vi } from 'vitest';
import {
  mobileDeviceCapabilities,
  performMobileDeviceAction
} from '@keeco/shared/api/mobileDevice';
import MobileDeviceData from './MobileDeviceData';

vi.mock('@keeco/shared/auth', () => ({
  useAuth: () => ({ user: { kind: 'local-owner', ownerId: 'owner' } })
}));
vi.mock('../pages/usePluginCatalog', () => ({
  usePluginCatalog: () => ({ data: { packages: [], installations: [] } })
}));
vi.mock('@keeco/shared/api/mobileDevice', async (original) => ({
  ...(await original<typeof import('@keeco/shared/api/mobileDevice')>()),
  mobileDeviceCapabilities: vi.fn(async () => ['accesses.read']),
  performMobileDeviceAction: vi.fn()
}));

vi.mock('@keeco/shared/hooks', () => ({
  useSelfExecutionModels: () => ({
    data: [
      {
        modelId: 'test-model',
        modelCatalogId: 'catalog-1',
        displayName: 'Model A',
        providerName: 'Provider A'
      }
    ]
  })
}));
const read = vi.mocked(performMobileDeviceAction);
afterEach(() => {
  cleanup();
  read.mockReset();
});

function mount() {
  return render(
    <MemoryRouter>
      <QueryClientProvider
        client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}
      >
        <MobileDeviceData />
      </QueryClientProvider>
    </MemoryRouter>
  );
}

it('reads the complete phone history through the old bridge and merges the latest 20 records', async () => {
  const actions = mobileTrackedActions;
  const rows = Array.from({ length: 24 }, (_, i) =>
    mobileAccessRecord.parse({
      ref: '01900000-0000-7000-8000-' + String(i).padStart(12, '0'),
      action: i % 2 ? 'signals.read' : actions[0],
      at: new Date(Date.UTC(2026, 11, 19, 0, 0, Math.floor(i / 2))).toISOString(),
      count: i,
      scope: {}
    })
  ).reverse();
  read.mockImplementation(async (_, input) => {
    const batch = mobileDeviceActions['accesses.read'].parse(input);
    return {
      status: 'completed',
      records: rows.filter((row) => batch.actions.includes(row.action))
    };
  });
  const { container } = mount();
  await screen.findByText('最近访问');
  expect(
    read.mock.calls.flatMap(([operation, input]) => {
      expect(operation).toBe('accesses.read');
      const batch = mobileDeviceActions['accesses.read'].parse(input);
      expect(batch.limit).toBe(20);
      expect(batch.actions.length).toBeLessThanOrEqual(128);
      return batch.actions;
    })
  ).toEqual(actions);
  expect(Array.from(container.querySelectorAll('strong'), (node) => node.textContent)).toEqual(
    rows.slice(0, 20).map((row) => row.count + ' 条')
  );
});

it('withholds partial history on an interrupted read and retries all batches', async () => {
  const record = mobileAccessRecord.parse({
    ref: '01900000-0000-7000-8000-000000000001',
    action: mobileTrackedActions[0],
    at: '2026-12-19T12:00:00Z',
    count: 42,
    scope: {}
  });
  const first = { status: 'completed' as const, records: [record] };
  read
    .mockResolvedValueOnce(first)
    .mockResolvedValueOnce({ status: 'cancelled' })
    .mockResolvedValueOnce(first)
    .mockResolvedValue({ status: 'completed', records: [] });
  mount();
  await screen.findByText('无法读取最近访问。');
  expect(screen.queryByText('42 条')).toBeNull();
  fireEvent.click(screen.getByText('重试'));
  await screen.findByText('42 条');
  expect(read.mock.calls[0]?.[1]).toEqual(read.mock.calls[2]?.[1]);
});

it('stops reading the previous account when leaving the phone data page', async () => {
  let finish!: () => void;
  const pending = new Promise<Awaited<ReturnType<typeof performMobileDeviceAction>>>((resolve) => {
    finish = () => resolve({ status: 'completed', records: [] });
  });
  read.mockReturnValueOnce(pending);
  const { unmount } = mount();
  await waitFor(() => expect(read).toHaveBeenCalledTimes(1));
  unmount();
  expect(read.mock.calls[0]?.[2]?.aborted).toBe(true);
  finish();
  await pending;
  expect(read).toHaveBeenCalledTimes(1);
});

it('shows the no-recipient default and saves only the chosen model before explicit all-model consent', async () => {
  vi.mocked(mobileDeviceCapabilities).mockResolvedValueOnce(['scope.read', 'scope.write']);
  read.mockImplementation(async (action, input) => {
    const scope =
      action === 'scope.write'
        ? mobileDeviceActions['scope.write'].parse(input).scope
        : { models: [] };
    return { status: 'completed', data: { scope } };
  });
  mount();
  const toggle = await screen.findByRole('switch', { name: '任何模型都可以接收' });
  expect(toggle.getAttribute('aria-checked')).toBe('false');
  fireEvent.click(screen.getByRole('button', { name: '尚未选择' }));
  await screen.findByText('Provider A');
  fireEvent.click(screen.getByRole('checkbox'));
  fireEvent.click(screen.getByRole('button', { name: '完成' }));
  await screen.findByText('已选 1 个');
  expect(read.mock.calls.at(-1)?.[1]).toEqual({
    domain: 'recipients',
    scope: { models: ['catalog-1'] }
  });
  fireEvent.click(toggle);
  await waitFor(() => expect(toggle.getAttribute('aria-checked')).toBe('true'));
  expect(read.mock.calls.at(-1)?.[1]).toEqual({ domain: 'recipients', scope: {} });
  fireEvent.click(toggle);
  await screen.findByText('尚未选择');
  expect(read.mock.calls.at(-1)?.[1]).toEqual({ domain: 'recipients', scope: { models: [] } });
});
