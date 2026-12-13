import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { MOBILE_FORM_QUERY } from '@keeco/shared/hooks/useMobileForm';
import { PeerConnectDialog } from './PeerConnectDialog';
const request = vi.hoisted(() => vi.fn());
vi.mock('@keeco/shared/api/client', () => ({ apiRequest: request }));
const changed = vi.fn(),
  closed = vi.fn();
const mount = (options: { initialTab?: 'invite' | 'join' | 'nearby' } = {}) =>
  render(
    <QueryClientProvider
      client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}
    >
      <MemoryRouter>
        <PeerConnectDialog
          remoteAvailable
          name="我的电脑"
          {...options}
          onClose={closed}
          onChanged={changed}
        />
      </MemoryRouter>
    </QueryClientProvider>
  );
beforeEach(() => {
  request.mockReset();
  vi.stubGlobal('__keecoCodeScanner', { scan: vi.fn(), cancel: vi.fn() });
  changed.mockReset();
  closed.mockReset();
});
it('previews without starting networking and keeps the entered code after connection failure', async () => {
  request.mockImplementation(async (url: string) => {
    if (url.endsWith('/preview')) return { label: '家里的电脑', expiresAt: '2030-01-01T00:00:00Z' };
    if (url.endsWith('/join')) throw new Error('设备暂时无法连接');
    return {};
  });
  mount();
  fireEvent.click(screen.getByRole('tab', { name: '连接对方' }));
  fireEvent.change(screen.getByLabelText('连接码'), { target: { value: 'private-invitation' } });
  fireEvent.click(screen.getByRole('button', { name: '继续' }));
  await screen.findByText('家里的电脑');
  expect(request).toHaveBeenCalledTimes(1);
  expect(request.mock.calls[0]![0]).toMatch(/\/preview$/);
  fireEvent.click(screen.getByRole('button', { name: '连接这台设备' }));
  await screen.findByText('设备暂时无法连接');
  expect(screen.queryByLabelText('连接码')).toBeNull();
  fireEvent.click(screen.getByRole('button', { name: '输入连接码' }));
  expect((screen.getByLabelText('连接码') as HTMLTextAreaElement).value).toBe('private-invitation');
  expect(closed).not.toHaveBeenCalled();
  expect(request.mock.calls.slice(1).map((call) => call[0].split('/').at(-1))).toEqual([
    'prepare',
    'join'
  ]);
});
it('creates a local invitation with automatic network selection and lets the user invalidate it', async () => {
  request.mockImplementation(async (url: string) =>
    url.endsWith('/invite')
      ? { code: 'secret', expiresAt: '2030-01-01T00:00:00Z' }
      : url.endsWith('/status')
        ? { pairs: [] }
        : {}
  );
  mount();
  fireEvent.click(screen.getByRole('tab', { name: '让对方连接' }));
  const copyCode = await screen.findByRole('button', { name: '复制连接码' });
  expect(copyCode.classList.contains('ant-btn-variant-solid')).toBe(true);
  expect(request.mock.calls[0]).toEqual([
    '/api/v1/connectors/devices/lan/prepare',
    { method: 'POST', body: { label: '我的电脑' } }
  ]);
  expect(screen.queryByText('网卡')).toBeNull();
  fireEvent.click(screen.getByRole('button', { name: '撤销连接码' }));
  await waitFor(() =>
    expect(request).toHaveBeenCalledWith('/api/v1/connectors/devices/lan/cancel-invite', {
      method: 'POST',
      body: {}
    })
  );
  await screen.findByRole('button', { name: '生成连接码' });
});

it('keeps the outgoing request visible until the peer acknowledges pairing without granting resources', async () => {
  request.mockImplementation(async (url: string) => {
    if (url.endsWith('/preview')) return { label: '家里的电脑', expiresAt: '2030-01-01T00:00:00Z' };
    if (url.endsWith('/join')) return { pairingId: 'pair' };
    if (url.endsWith('/status'))
      return {
        pairs: [
          {
            id: 'pair',
            label: '家里的电脑',
            direction: 'outgoing',
            state: 'pending',
            acknowledged: false,
            verificationCode: '12345 67890',
            grants: []
          }
        ]
      };
    return {};
  });
  mount();
  fireEvent.click(screen.getByRole('tab', { name: '连接对方' }));
  fireEvent.change(screen.getByLabelText('连接码'), { target: { value: 'private-invitation' } });
  fireEvent.click(screen.getByRole('button', { name: '继续' }));
  await screen.findByText('家里的电脑');
  fireEvent.click(screen.getByRole('button', { name: '连接这台设备' }));
  await screen.findByText('请在另一台设备上核对并允许连接');
  expect(screen.getByText('12345 67890')).toBeTruthy();
  expect(screen.queryByText('配对完成')).toBeNull();
  expect(closed).not.toHaveBeenCalled();
  expect(request.mock.calls.some(([url]) => url.endsWith('/grant'))).toBe(false);
});

it.each(['desktop default', 'unchecked', 'unavailable', 'rejected', 'mobile default'] as const)(
  'submits the matching-code decision with the selected session access (%s)',
  async (scenario) => {
    const mobile = scenario === 'mobile default';
    if (mobile) {
      const matchMedia = window.matchMedia;
      vi.stubGlobal('matchMedia', (query: string) => ({
        ...matchMedia(query),
        matches: query === MOBILE_FORM_QUERY
      }));
    }
    let state = 'pending';
    request.mockImplementation(async (url: string) => {
      if (url.endsWith('/invite'))
        return {
          invitationId: 'current-invite',
          code: 'secret',
          expiresAt: '2030-01-01T00:00:00Z'
        };
      if (url.endsWith('/status'))
        return {
          ownerSessionAccessAvailable: scenario !== 'unavailable',
          pairs: [
            {
              id: 'other',
              invitationId: 'earlier-invite',
              label: '其他设备',
              state: 'pending',
              direction: 'incoming',
              grants: []
            },
            {
              id: 'incoming',
              invitationId: 'current-invite',
              label: '手机',
              direction: 'incoming',
              state,
              acknowledged: false,
              verificationCode: '12345 67890',
              grants: []
            }
          ]
        };
      if (url.endsWith('/decide')) state = scenario === 'rejected' ? 'rejected' : 'paired';
      return {};
    });
    mount();
    fireEvent.click(screen.getByRole('tab', { name: '让对方连接' }));
    await screen.findByText('请核对两台设备上的数字');
    expect(screen.queryByText('其他设备')).toBeNull();
    expect(request.mock.calls.some(([url]) => url.endsWith('/decide'))).toBe(false);
    const ownDevice = screen.queryByRole<HTMLInputElement>('checkbox', {
      name: '这是我的设备，可用我的账号访问会话'
    });
    if (scenario === 'unavailable') expect(ownDevice).toBeNull();
    else expect(ownDevice?.checked).toBe(!mobile);
    if (scenario === 'unchecked') fireEvent.click(ownDevice!);
    const approve = scenario !== 'rejected';
    fireEvent.click(screen.getByRole('button', { name: approve ? '一致，允许连接' : '拒绝' }));
    await screen.findByText(approve ? '等待另一台设备确认完成…' : '已拒绝连接');
    expect(request).toHaveBeenCalledWith('/api/v1/connectors/devices/lan/decide', {
      method: 'POST',
      body: {
        pairingId: 'incoming',
        approve,
        ...(scenario === 'desktop default' ? { useOwnerSessions: true } : {})
      }
    });
    expect(screen.queryByText('配对完成')).toBeNull();
  }
);

afterEach(() => vi.unstubAllGlobals());

it('starts on scan or input on camera-capable devices and keeps typed text when scanning is cancelled', async () => {
  const scan = vi.fn(async () => ({ status: 'cancelled' }));
  vi.stubGlobal('__keecoCodeScanner', { scan, cancel: vi.fn() });
  mount();
  expect(screen.getByRole('tab', { name: '连接对方' }).getAttribute('aria-selected')).toBe('true');
  fireEvent.change(screen.getByLabelText('连接码'), { target: { value: 'saved-code' } });
  fireEvent.click(screen.getByRole('button', { name: '扫一扫' }));
  await waitFor(() => expect(scan).toHaveBeenCalledOnce());
  expect((screen.getByLabelText('连接码') as HTMLTextAreaElement).value).toBe('saved-code');
  expect(request).not.toHaveBeenCalled();
  expect(closed).not.toHaveBeenCalled();
});

it('discards a slow scanned-code preview after the user replaces the code', async () => {
  let finish!: (value: unknown) => void;
  request.mockReturnValue(
    new Promise((resolve) => {
      finish = resolve;
    })
  );
  render(
    <QueryClientProvider
      client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}
    >
      <PeerConnectDialog
        remoteAvailable
        name="我的电脑"
        initialCode="old-code"
        onClose={closed}
        onChanged={changed}
      />
    </QueryClientProvider>
  );
  fireEvent.change(screen.getByLabelText('连接码'), { target: { value: 'new-code' } });
  await import('@testing-library/react').then(({ act }) =>
    act(async () => finish({ label: '旧设备', expiresAt: '2030-01-01T00:00:00Z' }))
  );
  expect(screen.queryByText('旧设备')).toBeNull();
  expect((screen.getByLabelText('连接码') as HTMLTextAreaElement).value).toBe('new-code');
  expect(screen.getByRole('button', { name: '继续' })).toBeTruthy();
});

it('keeps the short remote code and offers service authorization before metadata can be resolved', async () => {
  const { peerConnectionReference } = await import('@keeco/contracts');
  const code = peerConnectionReference({
    endpoint: 'https://service.example',
    fingerprint: 'ab'.repeat(32),
    secret: 'a'.repeat(43),
    relay: {
      invitationId: '019a1234-0000-7000-8000-000000000101',
      deviceId: '019a1234-0000-7000-8000-000000000102',
      ticket: 'b'.repeat(43)
    }
  });
  request.mockImplementation(async (url: string) => {
    if (url.endsWith('/preview')) throw new Error('请先连接服务');
    if (url.endsWith('/remote-services')) return { services: [] };
    return {};
  });
  render(
    <QueryClientProvider
      client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}
    >
      <PeerConnectDialog
        remoteAvailable
        name="我的电脑"
        initialCode={code}
        onClose={closed}
        onChanged={changed}
      />
    </QueryClientProvider>
  );
  await screen.findByRole('button', { name: '连接服务' });
  expect((screen.getByLabelText('连接码') as HTMLTextAreaElement).value).toBe(code);
  expect((screen.getByRole('button', { name: '继续' }) as HTMLButtonElement).disabled).toBe(true);
  expect(request.mock.calls.some(([url]) => url.endsWith('/remote-join'))).toBe(false);
});

it('lists nearby discovery candidates without identity claims and identifies paired devices only via verification', async () => {
  let verifies = true;
  let savedEndpoint = 'https://192.0.2.19:4311';
  request.mockImplementation(async (url: string) => {
    if (url.endsWith('/check-connection')) {
      savedEndpoint = 'https://192.0.2.20:4311';
      return {};
    }
    if (url.endsWith('/status'))
      return {
        pairs: [
          {
            id: '019a1234-0000-7000-8000-000000000201',
            endpoint: savedEndpoint,
            state: 'paired'
          }
        ]
      };
    if (url.endsWith('/discovery/interfaces'))
      return {
        addresses: [
          {
            interfaceName: 'en0',
            address: '192.0.2.10',
            family: 'IPv4',
            cidr: '192.0.2.0/24',
            internal: false,
            discoveryAvailable: true
          }
        ]
      };
    if (url.endsWith('/discovery/scan'))
      return {
        candidates: [
          {
            serviceName: 'KeeCo-a1b2c3',
            interfaceName: 'en0',
            localAddress: '192.0.2.10',
            address: '192.0.2.20',
            port: 4311,
            discoveryVersion: '1',
            supportedDiscoveryVersion: true,
            verified: false,
            expiresAt: '2030-01-01T00:00:00Z'
          },
          {
            serviceName: 'KeeCo-unknown',
            interfaceName: 'en0',
            localAddress: '192.0.2.10',
            address: '192.0.2.30',
            port: 4311,
            discoveryVersion: '9',
            supportedDiscoveryVersion: false,
            verified: false,
            expiresAt: '2030-01-01T00:00:00Z'
          }
        ],
        completedAt: '2030-01-01T00:00:00Z'
      };
    if (url.endsWith('/nearby-verify')) {
      if (!verifies) throw new Error('verification unavailable');
      return {
        identified: [
          {
            pairingId: '019a1234-0000-7000-8000-000000000201',
            deviceId: '019a1234-0000-7000-8000-000000000202',
            label: '家里的电脑',
            endpoint: 'https://192.0.2.20:4311',
            candidate: { address: '192.0.2.20', port: 4311 }
          }
        ]
      };
    }
    if (url.endsWith('/invite'))
      return { code: 'nearby-invitation', expiresAt: '2030-01-01T00:00:00Z' };
    return { pairs: [] };
  });
  mount({ initialTab: 'nearby' });
  expect(
    (await screen.findByRole('tab', { name: '查找附近设备' })).getAttribute('aria-selected')
  ).toBe('true');
  fireEvent.click(await screen.findByRole('button', { name: '扫描附近设备' }));
  await screen.findByText('KeeCo-a1b2c3 · 192.0.2.20:4311');
  await screen.findByText(/家里的电脑/);
  fireEvent.click(screen.getByRole('button', { name: '更新地址' }));
  await screen.findByText('已配对设备的地址已更新');
  // The unsupported-version row stays present but is never sent to verification.
  expect(request.mock.calls.some(([url]) => url.endsWith('/nearby-verify'))).toBe(true);
  expect(request).toHaveBeenCalledWith('/api/v1/connectors/devices/lan/nearby-verify', {
    method: 'POST',
    body: { candidates: [{ address: '192.0.2.20', port: 4311 }] }
  });
  expect(screen.getByText('版本不兼容')).toBeTruthy();
  verifies = false;
  fireEvent.click(screen.getByRole('button', { name: '重新扫描' }));
  await screen.findByText('KeeCo-a1b2c3');
  expect(screen.queryByText('家里的电脑')).toBeNull();
  expect(screen.queryByRole('button', { name: '更新地址' })).toBeNull();
  // Assist actions keep the invitation handshake as the only pairing path.
  fireEvent.click(screen.getByRole('button', { name: '显示连接码' }));
  await screen.findByRole('button', { name: '复制连接码' });
  fireEvent.click(screen.getByRole('tab', { name: '连接对方' }));
  await screen.findByLabelText('连接码');
});

it('keeps code entry available when the nearby network cannot be read', async () => {
  request.mockImplementation(async (url: string) => {
    if (url.endsWith('/discovery/interfaces')) throw new Error('discovery unavailable');
    return { pairs: [] };
  });
  mount({ initialTab: 'nearby' });
  await screen.findByText('附近设备发现不可用，请检查网络');
  fireEvent.click(screen.getByRole('button', { name: '输入连接码' }));
  await screen.findByLabelText('连接码');
  expect(
    request.mock.calls.some(([url]) => url.endsWith('/prepare') || url.endsWith('/invite'))
  ).toBe(false);
});

it('cancels an outgoing request without losing the code or silently granting content', async () => {
  request.mockImplementation(async (url: string) => {
    if (url.endsWith('/preview')) return { label: '电脑', expiresAt: '2030-01-01T00:00:00Z' };
    if (url.endsWith('/join')) return { pairingId: 'pending-pair' };
    if (url.endsWith('/status'))
      return {
        pairs: [
          {
            id: 'pending-pair',
            peerDeviceId: 'device',
            label: '电脑',
            state: 'pending',
            direction: 'outgoing',
            acknowledged: false,
            grants: []
          }
        ]
      };
    return {};
  });
  mount();
  fireEvent.change(screen.getByLabelText('连接码'), { target: { value: 'saved-code' } });
  fireEvent.click(screen.getByRole('button', { name: '继续' }));
  fireEvent.click(await screen.findByRole('button', { name: '连接这台设备' }));
  fireEvent.click(await screen.findByRole('button', { name: '取消请求' }));
  await screen.findByText('连接请求已取消');
  expect((screen.getByLabelText('连接码') as HTMLTextAreaElement).value).toBe('saved-code');
  expect(request).toHaveBeenCalledWith('/api/v1/connectors/devices/lan/revoke', {
    method: 'POST',
    body: { pairingId: 'pending-pair' }
  });
  expect(request.mock.calls.some(([url]) => url.endsWith('/grant'))).toBe(false);
});

it('opens the exact paired device after acknowledgement, without granting access automatically', async () => {
  request.mockImplementation(async (url: string) => {
    if (url.endsWith('/preview')) return { label: '电脑', expiresAt: '2030-01-01T00:00:00Z' };
    if (url.endsWith('/join')) return { pairingId: 'complete-pair' };
    if (url.endsWith('/status'))
      return {
        pairs: [
          {
            id: 'complete-pair',
            peerDeviceId: 'complete-device',
            label: '电脑',
            state: 'paired',
            direction: 'outgoing',
            acknowledged: true,
            grants: []
          }
        ]
      };
    return {};
  });
  mount();
  fireEvent.change(screen.getByLabelText('连接码'), { target: { value: 'saved-code' } });
  fireEvent.click(screen.getByRole('button', { name: '继续' }));
  fireEvent.click(await screen.findByRole('button', { name: '连接这台设备' }));
  const next = await screen.findByRole('link', { name: '查看设备会话' });
  expect(next.getAttribute('href')).toBe('/?homeDevice=complete-device');
  fireEvent.click(next);
  expect(closed).toHaveBeenCalledOnce();
  expect(request.mock.calls.some(([url]) => url.endsWith('/grant'))).toBe(false);
});

it('generates the local QR code immediately on desktop without asking for its existing name again', async () => {
  vi.unstubAllGlobals();
  request.mockImplementation(async (url: string) =>
    url.endsWith('/invite')
      ? { code: 'invitation', expiresAt: '2030-01-01T00:00:00Z' }
      : { pairs: [] }
  );
  mount();
  await screen.findByRole('button', { name: '复制连接码' });
  expect(screen.queryByLabelText('这台设备的名称')).toBeNull();
  expect(request.mock.calls.filter(([url]) => url.endsWith('/prepare'))).toHaveLength(1);
  expect(request.mock.calls.filter(([url]) => url.endsWith('/invite'))).toHaveLength(1);
});

it('pauses the 1s expiry timer while hidden and catches up immediately when visible again', async () => {
  vi.unstubAllGlobals();
  let visibility: DocumentVisibilityState = 'visible';
  const visibilitySpy = vi
    .spyOn(document, 'visibilityState', 'get')
    .mockImplementation(() => visibility);
  const setIntervalSpy = vi.spyOn(window, 'setInterval');
  const clearIntervalSpy = vi.spyOn(window, 'clearInterval');
  const baseTime = new Date('2030-01-01T00:00:00Z').getTime();
  let fakeNow = baseTime;
  const nowSpy = vi.spyOn(Date, 'now').mockImplementation(() => fakeNow);
  try {
    request.mockImplementation(async (url: string) =>
      url.endsWith('/invite')
        ? { code: 'invitation', expiresAt: new Date(baseTime + 10_000).toISOString() }
        : { pairs: [] }
    );
    mount();
    await screen.findByRole('button', { name: '复制连接码' });
    expect(setIntervalSpy.mock.calls.filter((call) => call[1] === 1000)).toHaveLength(1);

    visibility = 'hidden';
    await act(async () => {
      document.dispatchEvent(new Event('visibilitychange'));
    });
    expect(clearIntervalSpy).toHaveBeenCalled();

    visibility = 'visible';
    fakeNow = baseTime + 5000;
    await act(async () => {
      document.dispatchEvent(new Event('visibilitychange'));
    });
    expect(setIntervalSpy.mock.calls.filter((call) => call[1] === 1000)).toHaveLength(2);

    fakeNow = baseTime + 12_000;
    await act(async () => {
      document.dispatchEvent(new Event('visibilitychange'));
    });
    await screen.findByText('连接码已过期，请重新生成。');
  } finally {
    nowSpy.mockRestore();
    visibilitySpy.mockRestore();
    clearIntervalSpy.mockRestore();
    setIntervalSpy.mockRestore();
  }
});
