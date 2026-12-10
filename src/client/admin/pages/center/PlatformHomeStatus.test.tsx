import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import { PlatformHomeStatus } from './PlatformHomeStatus';

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

it('explains denied service access and recovers on retry', async () => {
  let serviceAccess = true;
  vi.spyOn(globalThis, 'fetch').mockImplementation(async (input) => {
    const url = new URL(String(input), location.origin);
    switch (url.pathname) {
      case '/api/center/v1/ops/service-monitor':
        return serviceAccess
          ? Response.json({ services: [{ status: 'ok' }, { status: 'error' }] })
          : Response.json({ error: { code: 'forbidden' } }, { status: 403 });
      default:
        throw new Error(url.pathname);
    }
  });
  const client = new QueryClient();
  render(
    <QueryClientProvider client={client}>
      <PlatformHomeStatus />
    </QueryClientProvider>
  );
  await screen.findByText('1 项服务采集异常');
  serviceAccess = false;
  await act(() => client.invalidateQueries({ queryKey: ['platform', 'ops', 'service-monitor'] }));
  await screen.findByText('无权查看节点运行状态');
  expect(screen.queryByText('1 项服务采集异常')).toBeNull();
  serviceAccess = true;
  fireEvent.click(screen.getByRole('button', { name: /重试/ }));
  await screen.findByText('1 项服务采集异常');
  expect(screen.queryByRole('button', { name: /重试/ })).toBeNull();
});
