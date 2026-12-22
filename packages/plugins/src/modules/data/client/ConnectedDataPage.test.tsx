import { App } from 'antd';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import ConnectedDataPage from './ConnectedDataPage';

const mock = vi.hoisted(() => ({ get: vi.fn(), command: vi.fn(), readOnly: false }));
vi.mock('@keeco/shared/api/client', () => ({ apiGet: mock.get, apiCommand: mock.command }));
vi.mock('@keeco/shared/auth', () => ({
  useAuth: () => ({ user: { kind: 'local-owner', id: 'owner', tenantId: 'tenant' } })
}));
vi.mock('@keeco/shared/hooks/useFileReadOnlyPresentation', () => ({
  useFileReadOnlyPresentation: () => mock.readOnly
}));
const source = {
  id: '019a77dc-57af-7000-8000-000000000001',
  name: '产品说明.pdf',
  source: 'document',
  sessionIds: ['019a77dc-57af-7000-8000-000000000002'],
  status: 'ready'
};
function page(workspace = false) {
  return render(
    <QueryClientProvider
      client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}
    >
      <MemoryRouter>
        <App>
          <ConnectedDataPage workspace={workspace} />
        </App>
      </MemoryRouter>
    </QueryClientProvider>
  );
}
beforeEach(() => {
  vi.resetAllMocks();
  mock.readOnly = false;
  mock.get.mockImplementation(async (url: string) =>
    url.includes('/sessions/') ? { session: { title: '产品发布讨论' } } : { items: [source] }
  );
  mock.command.mockResolvedValue({});
});
afterEach(cleanup);

it('opens a reading pane with the real session name and preserves the original navigation target', async () => {
  page();
  fireEvent.click(await screen.findByRole('button', { name: /产品说明.pdf/ }));
  expect(screen.queryByRole('dialog')).toBeNull();
  expect((await screen.findByRole('link', { name: '产品发布讨论' })).getAttribute('href')).toBe(
    `/session/${source.sessionIds[0]}`
  );
  expect(screen.queryByText('来源会话 1')).toBeNull();
  fireEvent.click(screen.getByRole('button', { name: '返回资料列表' }));
  expect(screen.queryByRole('heading', { name: source.name })).toBeNull();
});

it('requires explicit confirmation and keeps the source and recovery action when removal fails', async () => {
  mock.command.mockRejectedValueOnce(new Error('offline'));
  page();
  fireEvent.click(await screen.findByRole('button', { name: /产品说明.pdf/ }));
  fireEvent.click(screen.getByRole('button', { name: '移除资料' }));
  const dialog = await screen.findByRole('dialog', { name: '移除资料？' });
  expect(mock.command).not.toHaveBeenCalled();
  expect(within(dialog).getByText(/原文件及已有结果中的引用会保留/)).toBeTruthy();
  fireEvent.click(within(dialog).getByRole('button', { name: '移除资料' }));
  await within(dialog).findByRole('alert');
  expect(screen.getByRole('heading', { name: source.name })).toBeTruthy();
  expect(mock.command).toHaveBeenCalledWith('/api/v1/data/sources/remove', {
    generationId: source.id
  });
  fireEvent.click(within(dialog).getByRole('button', { name: '移除资料' }));
  await waitFor(() => expect(screen.queryByRole('heading', { name: source.name })).toBeNull());
});

it('keeps read-only source details useful without offering removal', async () => {
  mock.readOnly = true;
  page();
  fireEvent.click(await screen.findByRole('button', { name: /产品说明.pdf/ }));
  expect(await screen.findByRole('link', { name: '产品发布讨论' })).toBeTruthy();
  expect(screen.queryByRole('button', { name: '移除资料' })).toBeNull();
});

it('opens the plugin workspace table and removes only the confirmed source from the refreshed list', async () => {
  page(true);
  fireEvent.click(await screen.findByRole('button', { name: /查看详情.*产品说明.pdf/ }));
  await screen.findByRole('link', { name: '产品发布讨论' });
  fireEvent.click(screen.getByRole('button', { name: '移除资料' }));
  const dialog = await screen.findByRole('dialog', { name: '移除资料？' });
  expect(mock.command).not.toHaveBeenCalled();
  mock.get.mockResolvedValue({ items: [] });
  fireEvent.click(within(dialog).getByRole('button', { name: '移除资料' }));
  await screen.findByText('没有已接入资料');
  expect(mock.command).toHaveBeenCalledWith('/api/v1/data/sources/remove', {
    generationId: source.id
  });
});

it('keeps the workspace table behind the drawer and restores the same details on cancel', async () => {
  page(true);
  const entry = await screen.findByRole('button', { name: /查看详情.*产品说明.pdf/ });
  fireEvent.click(entry);
  const details = await screen.findByRole('dialog', { name: source.name });
  expect(entry.isConnected).toBe(true);
  fireEvent.click(within(details).getByRole('button', { name: '移除资料' }));
  const confirm = await screen.findByRole('dialog', { name: '移除资料？' });
  fireEvent.click(within(confirm).getByRole('button', { name: '保留资料' }));
  const restored = await screen.findByRole('dialog', { name: source.name });
  await within(restored).findByRole('link', { name: '产品发布讨论' });
  expect(mock.command).not.toHaveBeenCalled();
});
