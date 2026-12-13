import { act, fireEvent, render, screen, within } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { MemoryRouter } from 'react-router-dom';
import { expect, it, vi } from 'vitest';
import { LocalPeerConnections } from './LocalPeerConnections';

const api = vi.hoisted(() => vi.fn());
vi.mock('@keeco/shared/api/client', () => ({ apiRequest: api }));
vi.mock('./usePeerSessionDirectory', () => ({
  usePeerSessionDirectory: () => ({
    enabled: true,
    refreshDevice: vi.fn(),
    data: {
      groups: [
        { deviceId: 'a', label: '电脑', state: 'available', sessions: [{ id: 's' }] },
        {
          deviceId: 'b',
          label: '手机',
          state: 'available',
          sessionsState: 'not-shared',
          sessions: []
        }
      ]
    }
  })
}));

it('keeps inbound/outbound sharing separate and scopes connection checks to their device', async () => {
  let fail!: (error: Error) => void;
  api.mockImplementation((url: string, options?: { body?: { pairingId?: string } }) => {
    if (url.endsWith('/status'))
      return Promise.resolve({
        available: true,
        listener: 'listening',
        device: { label: '本机' },
        pairs: ['a', 'b'].map((id) => ({
          id,
          peerDeviceId: id,
          label: id === 'a' ? '电脑' : '手机',
          state: 'paired',
          acknowledged: true,
          grants: []
        }))
      });
    if (url.endsWith('/check-connection') && options?.body?.pairingId === 'a')
      return new Promise((_resolve, reject) => {
        fail = reject;
      });
    return Promise.resolve({});
  });
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const view = render(
    <MemoryRouter>
      <QueryClientProvider client={client}>
        <LocalPeerConnections />
      </QueryClientProvider>
    </MemoryRouter>
  );
  try {
    const a = within(await screen.findByRole('article', { name: '电脑' }));
    const b = within(screen.getByRole('article', { name: '手机' }));
    for (const article of screen.getAllByRole('article'))
      article.querySelector('details')!.open = true;
    expect(a.getByRole('link', { name: '查看会话 · 1' }).getAttribute('href')).toBe(
      '/?homeDevice=a'
    );
    expect(a.getByText('我可访问')).toBeTruthy();
    expect(a.getByText('共享给此设备')).toBeTruthy();
    expect(a.getByText('未允许此设备访问本机内容')).toBeTruthy();
    expect(b.getByText('此设备尚未向本机共享会话')).toBeTruthy();
    fireEvent.click(a.getByRole('button', { name: '检查连接' }));
    expect(a.getByRole('button', { name: '正在检查…' }).hasAttribute('disabled')).toBe(true);
    expect(b.getByRole('button', { name: '检查连接' }).hasAttribute('disabled')).toBe(false);
    await act(async () => {
      fail(new Error('电脑无法连接'));
    });
    expect(await a.findByRole('alert')).toHaveProperty('textContent', '电脑无法连接');
    expect(b.queryByRole('alert')).toBeNull();
  } finally {
    view.unmount();
    client.clear();
  }
});

it.each([
  { listener: 'listening', label: '我的工作电脑', status: '附近设备连接已开启' },
  { listener: 'off', label: undefined, status: '附近设备连接已关闭' },
  { listener: 'unavailable', label: undefined, status: '附近设备连接暂不可用' }
])(
  'shows the real local identity and $listener listener in the account card',
  async ({ listener, label, status }) => {
    api.mockResolvedValue({
      available: true,
      listener,
      defaultDeviceLabel: '这台平板',
      device: label ? { label } : null,
      pairs: []
    });
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const view = render(
      <MemoryRouter>
        <QueryClientProvider client={client}>
          <LocalPeerConnections showCurrentDevice />
        </QueryClientProvider>
      </MemoryRouter>
    );
    try {
      expect(await screen.findByRole('heading', { name: label ?? '这台平板' })).toBeTruthy();
      expect(screen.getByText(status)).toBeTruthy();
      expect(screen.getByRole('button', { name: '连接设备' })).toBeTruthy();
      expect(
        within(screen.getByRole('region', { name: '其他设备' })).getByText('还没有连接其他设备')
      ).toBeTruthy();
    } finally {
      view.unmount();
      client.clear();
    }
  }
);

it('offers registered tools for a device task grant even with retired settings disabled', async () => {
  api.mockImplementation(async (url: string) => {
    if (url.endsWith('/status'))
      return {
        available: true,
        listener: 'listening',
        device: { deviceId: 'local', label: '本机' },
        pairs: [
          {
            id: 'pair',
            peerDeviceId: 'a',
            label: '电脑',
            state: 'paired',
            acknowledged: true,
            grants: []
          }
        ]
      };
    if (url === '/api/v1/account/permission-activity')
      return {
        capabilities: [
          { capability: 'tools.load', title: '加载工具', registered: true, enabled: false },
          { capability: 'missing.tool', title: '未注册工具', registered: false, enabled: true },
          { capability: 'session.delegate', title: '转派任务', registered: true, enabled: true }
        ]
      };
    return {};
  });
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const view = render(
    <MemoryRouter>
      <QueryClientProvider client={client}>
        <LocalPeerConnections />
      </QueryClientProvider>
    </MemoryRouter>
  );
  try {
    const device = await screen.findByRole('article', { name: '电脑' });
    device.querySelector('details')!.open = true;
    fireEvent.click(within(device).getByRole('button', { name: '共享本机内容' }));
    fireEvent.click(await screen.findByRole('menuitem', { name: '任务执行' }));
    const dialog = within(await screen.findByRole('dialog'));
    fireEvent.mouseDown(dialog.getByRole('combobox', { name: '允许的工具' }));
    const selector = '.ant-select-item-option-content';
    expect(await screen.findByText('加载工具', { selector })).toBeTruthy();
    expect(screen.queryByText('未注册工具', { selector })).toBeNull();
    expect(screen.queryByText('转派任务', { selector })).toBeNull();
  } finally {
    view.unmount();
    client.clear();
  }
});
