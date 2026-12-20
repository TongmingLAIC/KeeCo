import { render, screen } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { expect, it, vi } from 'vitest';
import { TodoProject } from './TodoLinks';

const apiGet = vi.hoisted(() => vi.fn());
vi.mock('@keeco/shared/api', async (original) => ({
  ...(await original<typeof import('@keeco/shared/api')>()),
  apiGet
}));

it('explains an unavailable project catalog instead of an empty picker', async () => {
  apiGet.mockResolvedValue({
    available: false,
    unavailableReason: 'identity_unavailable',
    projects: []
  });
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  render(
    <QueryClientProvider client={client}>
      <TodoProject identity="owner" value="p1" onChange={() => {}} disabled={false} />
    </QueryClientProvider>
  );
  // The catalog is unavailable because the signed-in identity could not be
  // verified; an empty dropdown would hide that the user can fix it by signing
  // in again.
  expect(await screen.findByText(/暂时无法验证项目权限，请检查登录状态。/)).toBeTruthy();
});
