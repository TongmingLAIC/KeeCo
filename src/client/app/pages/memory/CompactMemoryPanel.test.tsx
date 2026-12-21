import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { afterEach, expect, it, vi } from 'vitest';
import { CompactMemoryPanel } from '../../../../../packages/plugins/src/modules/memory/client/CompactMemoryPanel';

const api = vi.hoisted(() => ({ scopes: vi.fn(), read: vi.fn() }));
vi.mock('../../../../../packages/plugins/src/modules/memory/client/transport', () => ({
  useMemoryTransport: () => ({ scopedMemoryApi: api })
}));
vi.mock('@keeco/shared/auth', () => ({ useAuth: () => ({ status: 'authenticated' }) }));
afterEach(cleanup);
it('shows accessible scopes and opens the concrete project selected in the preview', async () => {
  api.scopes.mockResolvedValue([
    { kind: 'personal', id: 'me', label: '个人记忆' },
    { kind: 'project', id: 'a', label: '项目甲' },
    { kind: 'project', id: 'b', label: '项目乙' }
  ]);
  api.read.mockImplementation(async ({ id }: { id: string }) => ({
    memory: { text: '正文 ' + id }
  }));
  const onLocationChange = vi.fn();
  render(
    <MemoryRouter>
      <QueryClientProvider client={new QueryClient()}>
        <CompactMemoryPanel
          Frame={({ children, footer }) => (
            <>
              {children}
              {footer}
            </>
          )}
          QueryMessage={({ children }) => <>{children}</>}
          onLocationChange={onLocationChange}
        />
      </QueryClientProvider>
    </MemoryRouter>
  );
  fireEvent.click(await screen.findByRole('button', { name: '项目' }));
  expect(screen.queryByRole('button', { name: '团队' })).toBeNull();
  fireEvent.mouseDown(screen.getByRole('combobox', { name: '所属项目' }));
  fireEvent.click(await screen.findByText('项目乙'));
  await screen.findByText('正文 b');
  const path = '/memory/personal?section=project&scope=b';
  expect(screen.getByRole('link', { name: '管理记忆' }).getAttribute('href')).toBe(path);
  await waitFor(() => expect(onLocationChange).toHaveBeenLastCalledWith(path));
});

it('marks a disabled memory as off, matching the memory page', async () => {
  api.scopes.mockResolvedValue([{ kind: 'personal', id: 'me', label: '个人记忆' }]);
  api.read.mockResolvedValue({
    memory: { text: '正文' },
    revision: 3,
    enabled: false,
    updatedAt: '2026-12-15T02:30:00.000Z'
  });
  render(
    <MemoryRouter>
      <QueryClientProvider client={new QueryClient()}>
        <CompactMemoryPanel
          Frame={({ children, footer }) => (
            <>
              {children}
              {footer}
            </>
          )}
          QueryMessage={({ children }) => <>{children}</>}
          onLocationChange={() => {}}
        />
      </QueryClientProvider>
    </MemoryRouter>
  );
  // The memory page says "已停用" for a disabled document; the preview must not
  // present it as active by omitting the state.
  await screen.findByText('正文');
  expect(screen.getByText(/已停用/)).toBeTruthy();
});

it('marks a private memory as 私密 in the preview, matching the memory page', async () => {
  api.scopes.mockResolvedValue([{ kind: 'personal', id: 'me', label: '个人记忆' }]);
  api.read.mockResolvedValue({
    memory: { text: '正文' },
    revision: 3,
    enabled: true,
    private: true,
    updatedAt: '2026-12-15T02:30:00.000Z'
  });
  render(
    <MemoryRouter>
      <QueryClientProvider client={new QueryClient()}>
        <CompactMemoryPanel
          Frame={({ children, footer }) => (
            <>
              {children}
              {footer}
            </>
          )}
          QueryMessage={({ children }) => <>{children}</>}
          onLocationChange={() => {}}
        />
      </QueryClientProvider>
    </MemoryRouter>
  );
  // The memory page marks a private document with "私密"; the preview must not
  // present it as an ordinary shared memory.
  await screen.findByText('正文');
  expect(screen.getByText(/私密/)).toBeTruthy();
});

it('dates the memory preview with the document updatedAt, matching the memory page', async () => {
  const updatedAt = '2026-12-15T02:30:00.000Z';
  api.scopes.mockResolvedValue([{ kind: 'personal', id: 'me', label: '个人记忆' }]);
  api.read.mockResolvedValue({
    memory: { text: '正文' },
    revision: 3,
    enabled: true,
    updatedAt
  });
  render(
    <MemoryRouter>
      <QueryClientProvider client={new QueryClient()}>
        <CompactMemoryPanel
          Frame={({ children, footer }) => (
            <>
              {children}
              {footer}
            </>
          )}
          QueryMessage={({ children }) => <>{children}</>}
          onLocationChange={() => {}}
        />
      </QueryClientProvider>
    </MemoryRouter>
  );
  // The memory page (MemoryDocument) dates the document with "更新于"; the
  // resource preview must not drop when the memory last changed.
  await screen.findByText('正文');
  expect(screen.getByText(/更新于/)).toBeTruthy();
});
