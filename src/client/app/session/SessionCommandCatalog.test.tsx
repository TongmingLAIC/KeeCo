import { act, cleanup, render, screen, waitFor } from '@testing-library/react';
import { apiGet } from '@keeco/shared/api';
import { afterEach, expect, it, vi } from 'vitest';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import {
  useComposerCommandCatalog,
  useCommandCatalogDemand
} from '@keeco/components/advanced/ComposerCommandCatalog';
import { queryKeys } from '../../shared/hooks/queryKeys';
import SessionCommandCatalog from './SessionCommandCatalog';

const state = vi.hoisted(() => ({ enabled: true }));
vi.mock('@keeco/shared/auth', () => ({
  useAuth: () => ({ status: 'authenticated', user: { id: 'owner', accountId: 'owner' } })
}));
vi.mock('@keeco/shared/api', () => ({
  apiGet: vi.fn(async () => ({
    commands: state.enabled ? [{ id: 'compact', command: '/compact' }] : [],
    reservedCommands: ['/compact']
  }))
}));
afterEach(() => {
  cleanup();
  vi.useRealTimers();
});
function Consumer({ active = true }: { active?: boolean }) {
  useCommandCatalogDemand(active);
  return (
    <div data-testid="catalog">
      {useComposerCommandCatalog()
        .map((c) => c.command)
        .join(',')}
    </div>
  );
}
it('does not repeatedly fetch an unchanged catalog during idle seconds', async () => {
  vi.useFakeTimers();
  vi.mocked(apiGet).mockClear();
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const page = (active: boolean) => (
    <QueryClientProvider client={client}>
      <SessionCommandCatalog>
        <Consumer active={active} />
      </SessionCommandCatalog>
    </QueryClientProvider>
  );
  const view = render(page(false));
  try {
    await act(() => vi.advanceTimersByTimeAsync(20_000));
    expect(apiGet).not.toHaveBeenCalled();
    view.rerender(page(true));
    await act(() => vi.advanceTimersByTimeAsync(100));
    view.rerender(page(false));
    await client.invalidateQueries({ queryKey: queryKeys.sessionPluginCatalog.current });
    expect(apiGet).toHaveBeenCalledTimes(1);
    await act(() => vi.advanceTimersByTimeAsync(40_000));
    expect(apiGet).toHaveBeenCalledTimes(1);
  } finally {
    view.unmount();
    client.clear();
  }
});
it('refreshes commands through the same invalidation key used by plugin management', async () => {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const view = render(
    <QueryClientProvider client={client}>
      <SessionCommandCatalog>
        <Consumer />
      </SessionCommandCatalog>
    </QueryClientProvider>
  );
  try {
    await waitFor(() => expect(screen.getByTestId('catalog').textContent).toBe('/compact'));
    state.enabled = false;
    await client.invalidateQueries({ queryKey: queryKeys.sessionPluginCatalog.current });
    await waitFor(() => expect(screen.getByTestId('catalog').textContent).toBe(''));
    state.enabled = true;
    await client.invalidateQueries({ queryKey: queryKeys.sessionPluginCatalog.current });
    await waitFor(() => expect(screen.getByTestId('catalog').textContent).toBe('/compact'));
  } finally {
    view.unmount();
    client.clear();
  }
});
