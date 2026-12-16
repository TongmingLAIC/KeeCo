import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { beforeEach, expect, it, vi } from 'vitest';
import PersonalContactsPage from './PersonalContactsPage';
import { ConfigProvider } from '@keeco/components/basic';

const api = vi.hoisted(() => ({
  list: vi.fn(),
  create: vi.fn(),
  update: vi.fn(),
  remove: vi.fn()
}));
vi.mock('@keeco/plugins/directory/client/api/personalContacts', () => ({
  personalContactsApi: api
}));
vi.mock('@keeco/shared/auth', () => ({
  useAuth: () => ({
    user: { kind: 'local-owner', ownerId: 'owner', userId: 'owner', tenantId: 'local' }
  })
}));
beforeEach(() => {
  Object.values(api).forEach((method) => method.mockReset());
});

it('preserves entered contact and request key after failed save, then displays the real saved record', async () => {
  api.list.mockResolvedValue({ contacts: [] });
  api.create.mockRejectedValueOnce(new Error('保存失败，请重试。')).mockResolvedValueOnce({
    contact: { id: 'server-id', name: '林一', email: '', phone: '', notes: '', revision: 1 }
  });
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false }, mutations: { retry: false } }
  });
  render(
    <QueryClientProvider client={client}>
      <MemoryRouter>
        <ConfigProvider theme={{ token: { motion: false } }}>
          <PersonalContactsPage />
        </ConfigProvider>
      </MemoryRouter>
    </QueryClientProvider>
  );
  await screen.findByText('暂无联系人');
  const create = screen.getByRole('button', { name: '添加联系人' });
  expect(create.classList.contains('ant-btn-variant-solid')).toBe(true);
  expect(screen.queryByRole('button', { name: '新建联系人' })).toBeNull();
  fireEvent.click(create);
  fireEvent.change(screen.getByRole('textbox', { name: '姓名' }), { target: { value: '林一' } });
  fireEvent.click(screen.getByRole('button', { name: '保存' }));
  await screen.findByText('保存失败，请重试。');
  expect((screen.getByRole('textbox', { name: '姓名' }) as HTMLInputElement).value).toBe('林一');
  const firstKey = api.create.mock.calls[0]![0].commandKey;
  await waitFor(() =>
    expect(screen.getByRole('button', { name: '保存' }).getAttribute('aria-busy')).toBe('false')
  );
  api.list.mockResolvedValue({
    contacts: [{ id: 'server-id', name: '林一', email: '', phone: '', notes: '', revision: 1 }]
  });
  fireEvent.click(screen.getByRole('button', { name: '保存' }));
  await waitFor(() => expect(api.create).toHaveBeenCalledTimes(2));
  await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
  expect(api.create.mock.calls[1]![0].commandKey).toBe(firstKey);
  await screen.findByRole('button', { name: '林一' });
  expect(screen.getByRole('button', { name: '新建联系人' })).toBeTruthy();
});

it('removes protected contact rows after authorization changes and recovers from a fresh response', async () => {
  api.list.mockResolvedValue({
    contacts: [
      { id: 'secret-contact', name: '受保护联系人', email: '', phone: '', notes: '', revision: 1 }
    ]
  });
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  render(
    <QueryClientProvider client={client}>
      <MemoryRouter>
        <ConfigProvider theme={{ token: { motion: false } }}>
          <PersonalContactsPage />
        </ConfigProvider>
      </MemoryRouter>
    </QueryClientProvider>
  );
  await screen.findByRole('button', { name: '受保护联系人' });
  api.list.mockRejectedValue(Object.assign(new Error('访问已撤销。'), { status: 403 }));
  fireEvent(window, new Event('keeco:authorizations-changed'));
  await screen.findByText('访问已撤销。');
  expect(screen.queryByRole('button', { name: '受保护联系人' })).toBeNull();
  api.list.mockResolvedValue({
    contacts: [
      { id: 'secret-contact', name: '重新获准联系人', email: '', phone: '', notes: '', revision: 1 }
    ]
  });
  fireEvent.click(screen.getByRole('button', { name: '重试' }));
  await screen.findByRole('button', { name: '重新获准联系人' });
  expect(screen.queryByText('访问已撤销。')).toBeNull();
});

it('names the contact being deleted, preserves its draft on cancel, and does not save from the confirmation', async () => {
  api.list.mockResolvedValue({
    contacts: [
      {
        id: 'contact-1',
        name: '林一',
        email: 'lin@example.test',
        phone: '',
        notes: '',
        revision: 3
      }
    ]
  });
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  render(
    <QueryClientProvider client={client}>
      <MemoryRouter>
        <ConfigProvider theme={{ token: { motion: false } }}>
          <PersonalContactsPage />
        </ConfigProvider>
      </MemoryRouter>
    </QueryClientProvider>
  );
  fireEvent.click(await screen.findByRole('button', { name: '林一' }));
  fireEvent.change(screen.getByRole('textbox', { name: '备注' }), {
    target: { value: '下周联系' }
  });
  fireEvent.click(screen.getByRole('button', { name: '删除' }));
  const dialog = screen.getByRole('dialog');
  expect(dialog.textContent).toContain('林一');
  fireEvent.submit(dialog.querySelector('form')!);
  expect(api.update).not.toHaveBeenCalled();
  expect(api.remove).not.toHaveBeenCalled();
  fireEvent.click(screen.getByRole('button', { name: '取消' }));
  expect((screen.getByRole('textbox', { name: '备注' }) as HTMLTextAreaElement).value).toBe(
    '下周联系'
  );
  fireEvent.click(screen.getByRole('button', { name: '删除' }));
  fireEvent.keyDown(screen.getByRole('dialog'), { key: 'Escape' });
  expect(screen.getByDisplayValue('下周联系')).toBeTruthy();
  expect(api.remove).not.toHaveBeenCalled();
});
