import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { ApiError } from '@keeco/shared/api/errors';
import { MemoryRouter } from 'react-router-dom';
import { expect, it, vi } from 'vitest';
import { LocalPeerConnections } from './LocalPeerConnections';

const api = vi.hoisted(() => vi.fn());
const directory = vi.hoisted(() => ({ isError: false, refetchDirectory: vi.fn() }));
vi.mock('@keeco/shared/api/client', () => ({ apiRequest: api }));
vi.mock('./usePeerSessionDirectory', () => ({
  usePeerSessionDirectory: () => ({
    ...directory,
    enabled: true,
    refreshingDevices: new Set<string>(),
    isDirectoryFetching: false,
    refreshDevice: vi.fn(),
    data: {
      groups: [
        {
          deviceId: 'a',
          pairingId: 'pair',
          label: '电脑',
          state: 'available',
          sessions: [
            { id: 's', title: '电脑会话', grantId: 'grant', actions: ['read', 'approval.respond'] }
          ]
        },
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

it('shows a single retry for a failed directory across paired devices and supersedes stale network errors', async () => {
  const client = new QueryClient();
  const status = {
    clientOnly: true,
    available: true,
    pairs: ['a', 'b'].map((id) => ({
      id,
      peerDeviceId: id,
      label: id,
      state: 'paired',
      acknowledged: true,
      grants: []
    }))
  };
  directory.isError = true;
  api
    .mockResolvedValueOnce({ ...status, error: 'peer_interface_unavailable' })
    .mockRejectedValueOnce(new Error('offline'))
    .mockResolvedValue(status);
  const view = render(
    <MemoryRouter>
      <QueryClientProvider client={client}>
        <LocalPeerConnections showCurrentDevice />
      </QueryClientProvider>
    </MemoryRouter>
  );
  try {
    await screen.findByText('网络已断开，请重新连接网络');
    expect(screen.getAllByText('设备会话读取失败')).toHaveLength(1);
    expect(screen.queryByText('查看会话 · 1')).toBeNull();
    await act(() => client.invalidateQueries({ queryKey: ['local-peer-connections'] }));
    await screen.findByText('连接状态读取失败');
    expect(screen.queryByText('网络已断开，请重新连接网络')).toBeNull();
    expect(screen.queryByText('设备会话读取失败')).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: '重试' }));
    expect(directory.refetchDirectory).toHaveBeenCalledOnce();
    await screen.findByText('设备会话读取失败');
    expect(screen.queryByText('连接状态读取失败')).toBeNull();
  } finally {
    directory.isError = false;
    view.unmount();
    client.clear();
  }
});

it('names the specific reason a blocked connection carries', async () => {
  api.mockImplementation(async (url: string) => {
    if (url.endsWith('/status'))
      return {
        available: true,
        listener: 'listening',
        device: { label: '本机' },
        pairs: [
          {
            id: 'a',
            peerDeviceId: 'a',
            label: '电脑',
            state: 'paired',
            acknowledged: true,
            connection: {
              state: 'blocked',
              path: 'lan',
              observedAt: '2026-12-18T10:00:00.000Z',
              error: 'peer_not_authorized'
            },
            grants: []
          }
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
    // connection.error carries the exact peer code; the generic blocked
    // sentence alone hides which identity/authorization step failed.
    expect(within(device).getByText(/设备未配对或已撤销/)).toBeTruthy();
  } finally {
    view.unmount();
    client.clear();
  }
});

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

it('requires both devices to opt in to renewal and keeps temporary and stop requests unchanged', async () => {
  let mutualAutoRenew = false;
  let networkAutoRenew = false;
  let upgradeRequired = true;
  let expiresAt = new Date(Date.now() + 900_000).toISOString();
  const configure = vi.fn();
  api.mockImplementation(async (url: string, { body }) => {
    if (url.endsWith('/remote-services')) return { services: [{ id: 'service', name: '连接站' }] };
    if (url.endsWith('/remote-configure')) {
      configure(body);
      networkAutoRenew = body.autoRenew === true;
      if (networkAutoRenew && upgradeRequired)
        throw new ApiError(409, 'Conflict', { error: { code: 'peer_renewal_upgrade_required' } });
      return { ready: !!body.connectionId, mutualAutoRenew: networkAutoRenew && mutualAutoRenew };
    }
    return {
      available: true,
      remoteAvailable: true,
      pairs: [
        {
          id: 'pair',
          peerDeviceId: 'a',
          label: '电脑',
          state: 'paired',
          acknowledged: true,
          grants: [],
          connectionMode: 'relay-only',
          networkExpiresAt: networkAutoRenew ? expiresAt : null,
          networkAutoRenew,
          networkMutualAutoRenew: networkAutoRenew && mutualAutoRenew
        }
      ]
    };
  });
  const client = new QueryClient();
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
    fireEvent.click(within(device).getByRole('button', { name: '更多操作' }));
    fireEvent.click(await screen.findByRole('menuitem', { name: '跨网络连接' }));
    const dialog = within(await screen.findByRole('dialog'));
    await dialog.findByText('连接站');
    const allow = dialog.getByRole('button', { name: '允许跨网络连接' });
    const temporary = {
      pairingId: 'pair',
      connectionId: 'service',
      ttlSeconds: 3600,
      mode: 'relay-only'
    };
    fireEvent.click(allow);
    await dialog.findByText('已允许跨网络连接。');
    expect(configure).toHaveBeenLastCalledWith(temporary);
    fireEvent.mouseDown(dialog.getByRole('combobox', { name: '允许连接多久' }));
    fireEvent.click(
      await screen.findByText('持续允许', { selector: '.ant-select-item-option-content' })
    );
    expect(dialog.getByText(/资源访问仍需单独授权/)).toBeTruthy();
    fireEvent.click(allow);
    await dialog.findByText('本机已保存设置。请更新另一台设备上的 KeeCo 后再开启自动续期。');
    await within(device).findByText(/仅本机持续允许/);
    upgradeRequired = false;
    fireEvent.click(allow);
    await dialog.findByText(/连接时长仍受对方许可限制/);
    expect(configure).toHaveBeenLastCalledWith({ ...temporary, autoRenew: true });
    const stamp = () => new Date(expiresAt).toLocaleString();
    expect(within(device).getByText(stamp() + ' 到期')).toBeTruthy();
    expect(dialog.getByText('有效至 ' + stamp())).toBeTruthy();
    expect(within(device).queryByText('续期许可')).toBeNull();
    expiresAt = new Date(Date.now() - 1000).toISOString();
    await act(() => client.invalidateQueries({ queryKey: ['local-peer-connections'] }));
    await within(device).findByText('续期许可');
    expect(within(device).getByText(/仅本机持续允许/)).toBeTruthy();
    expect(dialog.getByText('有效至 ' + stamp())).toBeTruthy();
    mutualAutoRenew = true;
    fireEvent.click(allow);
    await dialog.findByText('双方已开启自动续期。');
    await within(device).findByText('双方已开启自动续期');
    expect(within(device).queryByText('续期许可')).toBeNull();
    expect(within(device).queryByText(stamp() + ' 到期')).toBeNull();
    expect(dialog.queryByText(/有效至/)).toBeNull();
    fireEvent.click(dialog.getByRole('button', { name: '停止跨网络连接' }));
    await dialog.findByText('已停止跨网络连接。');
    expect(configure).toHaveBeenLastCalledWith({ ...temporary, connectionId: null });
  } finally {
    view.unmount();
    client.clear();
  }
});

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

it('checks and renews a paired phone connection through the relay and allows it to stop', async () => {
  api.mockClear();
  const pair = {
    id: 'pair',
    peerDeviceId: 'a',
    label: '电脑',
    state: 'paired',
    acknowledged: true,
    connectionMode: 'relay-only',
    grants: [],
    networkAutoRenew: true,
    networkMutualAutoRenew: true
  };
  api.mockImplementation(async (url: string) => {
    if (url.endsWith('/status'))
      return { available: true, clientOnly: true, remoteAvailable: true, pairs: [pair] };
    if (url.endsWith('/remote-services')) return { services: [{ id: 'service', name: '连接站' }] };
    if (url.endsWith('/check-connection')) return { label: '电脑' };
    if (url.endsWith('/remote-configure')) return { ready: true, mutualAutoRenew: true };
    throw new Error(url);
  });
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const view = render(
    <MemoryRouter>
      <QueryClientProvider client={client}>
        <LocalPeerConnections showCurrentDevice detailOnOpen="pair" />
      </QueryClientProvider>
    </MemoryRouter>
  );
  try {
    const detail = within(await screen.findByRole('dialog', { name: '设备详情' }));
    fireEvent.click(detail.getByRole('button', { name: '检查连接' }));
    await detail.findByText('连接正常');
    expect(api).toHaveBeenCalledWith('/api/v1/connectors/devices/lan/check-connection', {
      method: 'POST',
      body: { pairingId: 'pair' }
    });
    expect(detail.getByText('双方已开启自动续期')).toBeTruthy();
    fireEvent.click(detail.getByRole('button', { name: '跨网络连接' }));
    const network = within(await screen.findByRole('dialog', { name: '跨网络连接' }));
    await network.findByText('连接站');
    expect(network.queryByRole('combobox', { name: '连接方式' })).toBeNull();
    expect(network.queryByText('自动直连')).toBeNull();
    fireEvent.click(network.getByRole('button', { name: '允许跨网络连接' }));
    await network.findByText('双方已开启自动续期。');
    fireEvent.click(network.getByRole('button', { name: '停止跨网络连接' }));
    await network.findByText('已停止跨网络连接。');
    expect(detail.queryByText('连接正常')).toBeNull();
    expect(
      api.mock.calls
        .filter(([url]) => url.endsWith('/remote-configure'))
        .map(([, options]) => options.body)
    ).toEqual([
      {
        pairingId: 'pair',
        connectionId: 'service',
        mode: 'relay-only',
        ttlSeconds: 3600,
        autoRenew: true
      },
      { pairingId: 'pair', connectionId: null, mode: 'relay-only', ttlSeconds: 3600 }
    ]);
    expect(
      api.mock.calls.some(([url]) => /\/(grant|invite|remote-invite|configure)$/.test(url))
    ).toBe(false);
  } finally {
    view.unmount();
    client.clear();
  }
});

it('shows actual session rights in a client-only pairing and requires confirmation to disconnect', async () => {
  api.mockClear();
  api.mockImplementation(async (url: string) =>
    url.endsWith('/status')
      ? {
          available: true,
          remoteAvailable: true,
          clientOnly: true,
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
        }
      : {}
  );
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const view = render(
    <MemoryRouter>
      <QueryClientProvider client={client}>
        <LocalPeerConnections showCurrentDevice detailOnOpen="pair" />
      </QueryClientProvider>
    </MemoryRouter>
  );
  try {
    const detail = within(await screen.findByRole('dialog', { name: '设备详情' }));
    expect(detail.getByRole('link', { name: '设备会话' }).getAttribute('href')).toBe(
      '/?homeDevice=a'
    );
    fireEvent.click(detail.getByText('可用授权'));
    expect(detail.getByText('只读 · 响应审批')).toBeTruthy();
    expect(detail.queryByText('发送消息')).toBeNull();
    fireEvent.click(detail.getByRole('button', { name: '断开设备' }));
    const confirmation = within(await screen.findByRole('dialog', { name: '断开设备' }));
    const cancel = confirmation.getByRole('button', { name: '取消' });
    expect(cancel.nextElementSibling).toBe(confirmation.getByRole('button', { name: '确认撤销' }));
    fireEvent.click(cancel);
    await waitFor(() => {
      const dialog = screen.queryByRole('dialog', { name: '断开设备' });
      if (dialog) fireEvent.transitionEnd(dialog);
      expect(dialog).toBeNull();
    });
    expect(api.mock.calls.some(([url]) => url.endsWith('/revoke'))).toBe(false);
    fireEvent.click(detail.getByRole('button', { name: '断开设备' }));
    fireEvent.click(await screen.findByRole('button', { name: '确认撤销' }));
    await waitFor(() =>
      expect(api).toHaveBeenCalledWith('/api/v1/connectors/devices/lan/revoke', {
        method: 'POST',
        body: { pairingId: 'pair' }
      })
    );
    expect(api.mock.calls.some(([url]) => url.includes('/remote-'))).toBe(false);
  } finally {
    view.unmount();
    client.clear();
  }
});
