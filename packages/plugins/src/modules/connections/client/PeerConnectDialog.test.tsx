import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { MOBILE_FORM_QUERY } from '@keeco/shared/hooks/useMobileForm';
import { PeerConnectDialog } from './PeerConnectDialog';
import { peerConnectionReference } from '@keeco/contracts';
const request = vi.hoisted(() => vi.fn());
vi.mock('@keeco/shared/api/client', () => ({ apiRequest: request }));
const changed = vi.fn(),
  closed = vi.fn();
const mount = (
  options: {
    initialTab?: 'invite' | 'join' | 'nearby';
    clientOnly?: boolean;
    remoteAvailable?: boolean;
    initialCode?: string;
  } = {}
) =>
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
function generateLocalCode() {
  fireEvent.click(screen.getByRole('radio', { name: '同一 Wi-Fi 或有线网络' }));
  fireEvent.click(screen.getByRole('button', { name: '生成连接码' }));
}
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
  expect(request).not.toHaveBeenCalled();
  generateLocalCode();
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

it.each(['invite', 'join'] as const)(
  'offers opt-in renewal on the first remote %s',
  async (tab) => {
    const expiresAt = new Date(Date.now() + 600_000).toISOString();
    const service = {
      id: 'service',
      name: '连接站',
      baseUrl: 'https://service.example',
      instanceId: 'instance'
    };
    request.mockImplementation(async (url: string) => {
      if (url.endsWith('/remote-services')) return { services: [service] };
      if (url.endsWith('/preview'))
        return {
          remote: true,
          service,
          deviceId: peerId,
          fingerprint: credential.fingerprint,
          label: '另一台电脑',
          expiresAt
        };
      if (url.endsWith('/invite')) return { code: 'nearby', expiresAt };
      if (url.endsWith('/remote-invite')) return { code: 'remote', expiresAt };
      if (url.endsWith('/remote-join')) return { pairingId: 'pair' };
      if (url.endsWith('/status')) return { available: true, remoteAvailable: true, pairs: [] };
      return {};
    });
    mount({ initialTab: tab });
    if (tab === 'invite') {
      fireEvent.click(screen.getByRole('radio', { name: '不同网络连接' }));
    } else {
      fireEvent.change(screen.getByLabelText('连接码'), { target: { value: 'remote' } });
      fireEvent.click(screen.getByRole('button', { name: '继续' }));
    }
    await screen.findByText('连接站');
    expect(screen.getByText('1 小时')).toBeTruthy();
    fireEvent.mouseDown(screen.getByRole('combobox', { name: '允许连接多久' }));
    fireEvent.click(
      await screen.findByText('持续允许', { selector: '.ant-select-item-option-content' })
    );
    expect(screen.getByText(/双方都选择“持续允许”后才会自动续期/)).toBeTruthy();
    fireEvent.click(
      screen.getByRole('button', { name: tab === 'invite' ? '生成连接码' : '连接这台设备' })
    );
    await waitFor(() =>
      expect(request).toHaveBeenCalledWith(`/api/v1/connectors/devices/lan/remote-${tab}`, {
        method: 'POST',
        body: {
          connectionId: 'service',
          ttlSeconds: 3600,
          autoRenew: true,
          ...(tab === 'invite' ? { label: '我的电脑' } : { code: 'remote' })
        }
      })
    );
    if (tab === 'invite') {
      await screen.findByRole('button', { name: '复制连接码' });
      expect(
        request.mock.calls.some(([url]) => /\/(prepare|invite|cancel-invite)$/.test(url))
      ).toBe(false);
      expect(document.querySelector('time')?.dateTime).toBe(expiresAt);
    }
  }
);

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
    generateLocalCode();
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
    const deny = screen.getByRole('button', { name: '拒绝' });
    const allow = screen.getByRole('button', { name: '一致，允许连接' });
    expect(deny.nextElementSibling).toBe(allow);
    fireEvent.click(approve ? allow : deny);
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
  expect(document.querySelector('time[datetime="2030-01-01T00:00:00Z"]')).not.toBeNull();
  verifies = false;
  fireEvent.click(screen.getByRole('button', { name: '重新扫描' }));
  await screen.findByText('KeeCo-a1b2c3');
  expect(screen.queryByText('家里的电脑')).toBeNull();
  expect(screen.queryByRole('button', { name: '更新地址' })).toBeNull();
  // Assist actions keep the invitation handshake as the only pairing path.
  fireEvent.click(screen.getByRole('button', { name: '显示连接码' }));
  generateLocalCode();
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

it('keeps the existing desktop name and only listens after choosing and confirming the local option', async () => {
  vi.unstubAllGlobals();
  request.mockImplementation(async (url: string) =>
    url.endsWith('/invite')
      ? { code: 'invitation', expiresAt: '2030-01-01T00:00:00Z' }
      : { pairs: [] }
  );
  mount();
  expect(screen.getByRole('button', { name: '生成连接码' }).hasAttribute('disabled')).toBe(true);
  expect((screen.getByLabelText('这台设备的名称') as HTMLInputElement).value).toBe('我的电脑');
  fireEvent.click(screen.getByRole('radio', { name: '同一 Wi-Fi 或有线网络' }));
  expect(screen.getByText(/开启附近设备连接/)).toBeTruthy();
  expect(request).not.toHaveBeenCalled();
  fireEvent.click(screen.getByRole('button', { name: '生成连接码' }));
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
    generateLocalCode();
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

const peerId = '019a1234-0000-7000-8000-000000000102';
const pairId = '019a1234-0000-7000-8000-000000000103';
const endpoint = 'https://192.0.2.20:4311';
const credential = { fingerprint: 'ab'.repeat(32), secret: 'a'.repeat(43) };
const localCode = peerConnectionReference({ ...credential, endpoint });

it('recovers from camera denial with a masked device code and opens only an acknowledged pairing', async () => {
  const scan = vi.fn().mockRejectedValue(new Error('camera_denied'));
  vi.stubGlobal('__keecoCodeScanner', { scan, cancel: vi.fn() });
  let joined = false;
  request.mockImplementation(async (url: string) => {
    if (url.endsWith('/status'))
      return {
        available: true,
        clientOnly: true,
        pairs: joined
          ? [
              {
                id: pairId,
                peerDeviceId: peerId,
                label: '工作电脑',
                state: 'paired',
                acknowledged: true
              }
            ]
          : []
      };
    if (url.endsWith('/preview'))
      return {
        deviceId: peerId,
        label: '工作电脑',
        endpoint,
        fingerprint: credential.fingerprint,
        expiresAt: '2030-01-01T00:00:00Z'
      };
    if (url.endsWith('/join')) {
      joined = true;
      return { pairingId: pairId };
    }
    return {};
  });
  mount({ clientOnly: true });
  fireEvent.click(screen.getByRole('button', { name: '扫描设备名片' }));
  await screen.findByText(/相机权限未开启/);
  fireEvent.click(screen.getByRole('button', { name: '粘贴连接码' }));
  const input = screen.getByLabelText('连接码');
  expect(input.getAttribute('type')).toBe('password');
  fireEvent.change(input, { target: { value: localCode } });
  fireEvent.click(screen.getByRole('button', { name: '继续' }));
  await screen.findByText('工作电脑');
  expect(joined).toBe(false);
  expect(screen.queryByRole('link', { name: '查看设备会话' })).toBeNull();
  fireEvent.click(screen.getByRole('button', { name: '确认连接' }));
  expect((await screen.findByRole('link', { name: '查看设备会话' })).getAttribute('href')).toBe(
    '/?homeDevice=' + peerId
  );
  expect(request.mock.calls.filter(([url]) => url.endsWith('/join'))).toHaveLength(1);
  expect(
    request.mock.calls.some(([url]) => url.includes('/remote-') || url.endsWith('/grant'))
  ).toBe(false);
});

const relay = {
  id: '019a1234-0000-7000-8000-000000000104',
  baseUrl: 'https://service.example',
  instanceId: '019a1234-0000-7000-8000-000000000105',
  name: '连接服务'
};
const remoteCode = peerConnectionReference({
  ...credential,
  endpoint: relay.baseUrl,
  relay: {
    invitationId: '019a1234-0000-7000-8000-000000000101',
    deviceId: peerId,
    ticket: 'b'.repeat(43)
  }
});

it('shares only the compact device code after a click, with quiet cancellation and a copy fallback', async () => {
  const share = vi
    .fn()
    .mockRejectedValueOnce(new DOMException('cancelled', 'AbortError'))
    .mockRejectedValueOnce(new Error('private-share-detail'))
    .mockResolvedValueOnce(undefined);
  vi.stubGlobal('navigator', { userAgent: navigator.userAgent, share, canShare: () => true });
  request.mockImplementation(async (url: string) => {
    if (url.endsWith('/remote-services')) return { services: [relay] };
    if (url.endsWith('/remote-invite'))
      return {
        code: 'long-private-invitation',
        qrCode: remoteCode,
        expiresAt: '2030-01-01T00:00:00Z'
      };
    if (url.endsWith('/status')) return { pairs: [] };
    throw new Error(url);
  });
  mount({ initialTab: 'invite' });
  fireEvent.click(screen.getByRole('radio', { name: '不同网络连接' }));
  const generate = await screen.findByRole('button', { name: '生成连接码' });
  await waitFor(() => expect(generate.hasAttribute('disabled')).toBe(false));
  fireEvent.click(generate);
  const send = await screen.findByRole('button', { name: '分享连接码' });
  expect(share).not.toHaveBeenCalled();
  await act(async () => fireEvent.click(send));
  expect(share).toHaveBeenCalledWith({ text: remoteCode });
  expect(screen.queryByText(/无法分享/)).toBeNull();
  await act(async () => fireEvent.click(send));
  await screen.findByText('无法分享，请复制连接码或扫码。');
  expect(screen.queryByText('private-share-detail')).toBeNull();
  expect(screen.getByRole('button', { name: '复制连接码' })).toBeTruthy();
  expect(screen.getByRole('button', { name: '放大二维码' })).toBeTruthy();
  await act(async () => fireEvent.click(send));
  expect(share).toHaveBeenCalledTimes(3);
  expect(screen.queryByText(/无法分享/)).toBeNull();
});

it.each([false, true])(
  'only offers system share for a parseable, supported device code (supported=%s)',
  async (supported) => {
    const share = vi.fn();
    vi.stubGlobal('navigator', {
      userAgent: navigator.userAgent,
      share,
      canShare: () => supported
    });
    request.mockImplementation(async (url: string) =>
      url.endsWith('/invite')
        ? {
            code: supported ? 'keeco-service:https://company.example' : localCode,
            expiresAt: '2030-01-01T00:00:00Z'
          }
        : { pairs: [] }
    );
    mount({ initialTab: 'invite' });
    generateLocalCode();
    await screen.findByRole('button', { name: '复制连接码' });
    expect(screen.queryByRole('button', { name: '分享连接码' })).toBeNull();
    expect(share).not.toHaveBeenCalled();
  }
);

it('reads a device code only on paste, preserves manual input on denial, and waits before previewing', async () => {
  const readText = vi
    .fn()
    .mockRejectedValueOnce(new Error('private-clipboard-detail'))
    .mockResolvedValueOnce(localCode);
  vi.stubGlobal('navigator', { userAgent: navigator.userAgent, clipboard: { readText } });
  mount({ initialTab: 'join' });
  const paste = screen.getByRole('button', { name: '粘贴连接码' });
  const input = screen.getByLabelText('连接码') as HTMLTextAreaElement;
  fireEvent.change(input, { target: { value: 'saved-code' } });
  expect(readText).not.toHaveBeenCalled();
  fireEvent.click(paste);
  await screen.findByText('无法读取剪贴板，请手动粘贴连接码。');
  expect(input.value).toBe('saved-code');
  expect(screen.queryByText('private-clipboard-detail')).toBeNull();
  fireEvent.click(paste);
  await waitFor(() => expect(input.value).toBe(localCode));
  expect(request).not.toHaveBeenCalled();
});

it('keeps the verified code for confirmation if clipboard access finishes late', async () => {
  let finish!: (code: string) => void;
  const readText = () =>
    new Promise<string>((resolve) => {
      finish = resolve;
    });
  vi.stubGlobal('navigator', { userAgent: navigator.userAgent, clipboard: { readText } });
  request.mockImplementation(async (url: string) => {
    if (url.endsWith('/preview')) return { label: '已核验设备', expiresAt: '2030-01-01T00:00:00Z' };
    if (url.endsWith('/join')) return { pairingId: pairId };
    return { pairs: [] };
  });
  mount({ initialTab: 'join' });
  fireEvent.change(screen.getByLabelText('连接码'), { target: { value: localCode } });
  fireEvent.click(screen.getByRole('button', { name: '粘贴连接码' }));
  fireEvent.click(screen.getByRole('button', { name: '继续' }));
  await screen.findByText('已核验设备');
  const otherCode = peerConnectionReference({ ...credential, endpoint: 'https://192.0.2.21:4311' });
  await act(async () => finish(otherCode));
  fireEvent.click(screen.getByRole('button', { name: '连接这台设备' }));
  await waitFor(() =>
    expect(request).toHaveBeenCalledWith('/api/v1/connectors/devices/lan/join', {
      method: 'POST',
      body: { code: localCode }
    })
  );
});

it('exports only the compact invitation and imports it without submitting a request', async () => {
  const write = vi.fn();
  const close = vi.fn();
  const picker = vi.fn(async () => ({ createWritable: async () => ({ write, close }) }));
  vi.stubGlobal('showSaveFilePicker', picker);
  request.mockImplementation(async (url: string) =>
    url.endsWith('/invite')
      ? { code: 'long-invitation', qrCode: localCode, expiresAt: '2030-01-01T00:00:00Z' }
      : { pairs: [] }
  );
  const issuer = mount({ initialTab: 'invite' });
  generateLocalCode();
  const save = await screen.findByRole('button', { name: '保存邀请文件' });
  expect(picker).not.toHaveBeenCalled();
  fireEvent.click(save);
  await waitFor(() => expect(close).toHaveBeenCalledOnce());
  expect(write).toHaveBeenCalledWith(localCode);
  issuer.unmount();
  request.mockClear();
  mount({ initialTab: 'join' });
  const file = new File([localCode], 'invite.txt', { type: 'text/plain' });
  Object.defineProperty(file, 'text', { value: async () => write.mock.calls[0]![0] });
  fireEvent.change(screen.getByLabelText('选择邀请文件'), { target: { files: [file] } });
  await waitFor(() =>
    expect((screen.getByLabelText('连接码') as HTMLTextAreaElement).value).toBe(localCode)
  );
  expect(request).not.toHaveBeenCalled();
});

it.each([false, true])(
  'only fetches the approval receipt once a submitted code has expired (phone=%s)',
  async (clientOnly) => {
    let joined = false;
    request.mockImplementation(async (url: string) => {
      if (url.endsWith('/remote-services')) return { services: [relay] };
      if (url.endsWith('/status'))
        return {
          available: true,
          remoteAvailable: true,
          pairs: joined
            ? [
                {
                  id: pairId,
                  peerDeviceId: peerId,
                  label: '电脑',
                  direction: 'outgoing',
                  state: 'pending',
                  acknowledged: false,
                  awaitingReceipt: true,
                  verificationCode: '11111 22222',
                  grants: []
                }
              ]
            : []
        };
      if (url.endsWith('/preview'))
        return {
          deviceId: peerId,
          fingerprint: credential.fingerprint,
          remote: true,
          service: relay,
          label: '电脑',
          expiresAt: '2030-01-01T00:00:00Z'
        };
      if (url.endsWith('/remote-join')) {
        joined = true;
        return { pairingId: pairId };
      }
      if (url.endsWith('/sync')) return { state: 'pending' };
      throw new Error(url);
    });
    mount({ clientOnly, initialCode: remoteCode });
    const confirm = await screen.findByRole('button', {
      name: clientOnly ? '确认连接' : '连接这台设备'
    });
    await waitFor(() => expect(confirm.hasAttribute('disabled')).toBe(false));
    fireEvent.click(confirm);
    await screen.findByText('连接码已过期，正在向电脑确认配对结果…');
    expect(screen.queryByText('11111 22222')).toBeNull();
    expect(screen.queryByRole('link', { name: '查看设备会话' })).toBeNull();
    expect(request.mock.calls.filter(([url]) => url.endsWith('/remote-join'))).toHaveLength(1);
    expect(request).toHaveBeenCalledWith('/api/v1/connectors/devices/lan/sync', {
      method: 'POST',
      body: { pairingId: pairId }
    });
  }
);

it('blocks a relay pairing on an older client-only bridge without requesting remote service commands', async () => {
  mount({ clientOnly: true, remoteAvailable: false, initialCode: remoteCode });
  await screen.findByText('此设备暂不支持跨网络连接');
  expect(request).not.toHaveBeenCalled();
  expect(screen.getByLabelText('连接码')).toBeTruthy();
});

const knownPeer = {
  id: pairId,
  peerDeviceId: peerId,
  fingerprint: credential.fingerprint,
  label: '家里的电脑',
  state: 'paired',
  acknowledged: true,
  connectionMode: 'lan-only',
  grants: []
};

function mockRepair(join: () => Promise<{ pairingId: string }>, pair = () => knownPeer) {
  request.mockImplementation(async (url: string) => {
    if (url.endsWith('/remote-services')) return { services: [relay] };
    if (url.endsWith('/status')) return { available: true, remoteAvailable: true, pairs: [pair()] };
    if (url.endsWith('/preview'))
      return {
        deviceId: peerId,
        label: knownPeer.label,
        fingerprint: credential.fingerprint,
        endpoint: null,
        remote: true,
        service: relay,
        expiresAt: '2030-01-01T00:00:00Z'
      };
    if (url.endsWith('/remote-join')) return join();
    throw new Error(url);
  });
}

it.each([true, false])(
  'restores the same paired device through a new code only after confirmation (phone=%s)',
  async (clientOnly) => {
    let finish!: (value: { pairingId: string }) => void;
    const join = vi.fn(
      () =>
        new Promise<{ pairingId: string }>((resolve) => {
          finish = resolve;
        })
    );
    mockRepair(join);
    mount({ clientOnly, initialTab: 'join' });
    fireEvent.change(screen.getByLabelText('连接码'), { target: { value: remoteCode } });
    const proceed = await screen.findByRole('button', { name: '继续' });
    await waitFor(() => expect(proceed.hasAttribute('disabled')).toBe(false));
    fireEvent.click(proceed);
    const restore = await screen.findByRole('button', { name: '恢复跨网络连接' });
    expect(screen.getByText(/已有授权不变/)).toBeTruthy();
    expect(screen.queryByText('设备已配对')).toBeNull();
    expect(join).not.toHaveBeenCalled();
    expect(screen.getByText('1 小时')).toBeTruthy();
    fireEvent.mouseDown(screen.getByRole('combobox', { name: '允许连接多久' }));
    fireEvent.click(
      await screen.findByText('持续允许', { selector: '.ant-select-item-option-content' })
    );
    fireEvent.click(restore);
    await waitFor(() => expect(join).toHaveBeenCalledOnce());
    expect(screen.getByText('正在恢复连接…')).toBeTruthy();
    expect(screen.queryByRole('link', { name: '查看设备会话' })).toBeNull();
    expect(request).toHaveBeenCalledWith('/api/v1/connectors/devices/lan/remote-join', {
      method: 'POST',
      body: { code: remoteCode, connectionId: relay.id, ttlSeconds: 3600, autoRenew: true }
    });
    await act(async () => finish({ pairingId: pairId }));
    await screen.findByText('跨网络连接已恢复');
    expect((await screen.findByRole('link', { name: '查看设备会话' })).getAttribute('href')).toBe(
      '/?homeDevice=' + peerId
    );
    expect(
      request.mock.calls.some(([url]) =>
        /\/(prepare|join|grant|revoke|decide|sync|remote-configure)$/.test(url)
      )
    ).toBe(false);
  }
);

it('rejects a changed device certificate before offering a relay repair', async () => {
  const join = vi.fn();
  mockRepair(join, () => ({ ...knownPeer, fingerprint: 'cd'.repeat(32) }));
  mount({ clientOnly: true, initialCode: remoteCode });
  await screen.findByText('设备证书已更改，请检查原配对记录。');
  expect(screen.queryByRole('button', { name: '恢复跨网络连接' })).toBeNull();
  expect(join).not.toHaveBeenCalled();
});

it.each(['revoked', 'different-pair', 'offline'])(
  'does not announce a failed repair (%s) as paired or reachable',
  async (failure) => {
    let revoked = false;
    const join = vi.fn(async () => {
      if (failure === 'offline') throw new Error('暂时无法连接对方设备');
      return { pairingId: 'another-pair' };
    });
    mockRepair(join, () => (revoked ? { ...knownPeer, state: 'revoked' } : knownPeer));
    mount({ clientOnly: true, initialCode: remoteCode });
    const restore = await screen.findByRole('button', { name: '恢复跨网络连接' });
    revoked = failure === 'revoked';
    fireEvent.click(restore);
    await screen.findByText(failure === 'offline' ? '暂时无法连接对方设备' : '连接状态读取失败');
    expect(join).toHaveBeenCalledTimes(revoked ? 0 : 1);
    expect(screen.queryByText('跨网络连接已恢复')).toBeNull();
    expect(screen.queryByText('设备已配对')).toBeNull();
    expect(screen.queryByRole('link', { name: '查看设备会话' })).toBeNull();
  }
);

const fullRemoteCode = btoa(
  JSON.stringify({
    version: 2,
    invitationId: '019a1234-0000-7000-8000-000000000101',
    secret: credential.secret,
    deviceId: peerId,
    label: 'Home',
    expiresAt: '2030-01-01T00:00:00Z',
    endpoint: null,
    certificate: 'c'.repeat(200),
    relay: {
      baseUrl: relay.baseUrl,
      instanceId: relay.instanceId,
      deviceId: peerId,
      ticket: 'b'.repeat(43)
    }
  })
)
  .replaceAll('+', '-')
  .replaceAll('/', '_')
  .replace(/=+$/, '');

it.each([
  { renew: false, full: false },
  { renew: true, full: false },
  { renew: false, full: true }
])(
  'previews a masked cellular invitation on the matching service and joins only after confirmation (renew=$renew, full=$full)',
  async ({ renew, full }) => {
    const code = full ? fullRemoteCode : remoteCode;
    let joined = false;
    request.mockImplementation(async (url: string) => {
      if (url.endsWith('/remote-services'))
        return {
          services: [
            relay,
            { ...relay, id: 'other', baseUrl: 'https://other.example' },
            ...(full ? [{ ...relay, id: 'retired', instanceId: 'old' }] : [])
          ]
        };
      if (url.endsWith('/status'))
        return {
          available: true,
          remoteAvailable: true,
          clientOnly: true,
          pairs: joined
            ? [
                {
                  id: pairId,
                  peerDeviceId: peerId,
                  label: '家里的电脑',
                  direction: 'outgoing',
                  state: 'pending',
                  verificationCode: '12345 23456'
                }
              ]
            : []
        };
      if (url.endsWith('/preview'))
        return {
          deviceId: peerId,
          label: '家里的电脑',
          remote: true,
          service: relay,
          endpoint: null,
          fingerprint: credential.fingerprint,
          expiresAt: '2030-01-01T00:00:00Z'
        };
      if (url.endsWith('/remote-join')) {
        joined = true;
        return { pairingId: pairId };
      }
      if (url.endsWith('/sync')) throw new Error('offline');
      throw new Error(url);
    });
    mount({ clientOnly: true, initialTab: 'join' });
    expect(screen.getByText(/使用蜂窝网络时/)).toBeTruthy();
    const input = screen.getByLabelText('连接码');
    expect(input.getAttribute('type')).toBe('password');
    fireEvent.change(input, { target: { value: code } });
    fireEvent.click(screen.getByRole('button', { name: '继续' }));
    await screen.findByText('家里的电脑');
    const reference = { code, connectionId: relay.id };
    expect(request).toHaveBeenCalledWith('/api/v1/connectors/devices/lan/preview', {
      method: 'POST',
      body: reference
    });
    expect(joined).toBe(false);
    expect(screen.getByText('service.example')).toBeTruthy();
    expect(screen.getByText('1 小时')).toBeTruthy();
    if (renew) {
      fireEvent.mouseDown(screen.getByRole('combobox', { name: '允许连接多久' }));
      fireEvent.click(
        await screen.findByText('持续允许', { selector: '.ant-select-item-option-content' })
      );
      expect(screen.getByText(/资源访问仍需单独授权/)).toBeTruthy();
    }
    fireEvent.click(screen.getByRole('button', { name: '确认连接' }));
    await screen.findByText('12345 23456');
    expect(request).toHaveBeenCalledWith('/api/v1/connectors/devices/lan/remote-join', {
      method: 'POST',
      body: { ...reference, ttlSeconds: 3600, ...(renew ? { autoRenew: true } : {}) }
    });
    expect(screen.queryByRole('link', { name: '查看设备会话' })).toBeNull();
    expect(
      request.mock.calls.some(([url]) =>
        /\/(prepare|join|invite|remote-invite|configure|decide|grant)$/.test(url)
      )
    ).toBe(false);
  }
);

it('does not preview a relay code through an unrelated service or start authorization implicitly', async () => {
  request.mockResolvedValue({ services: [{ ...relay, baseUrl: 'https://other.example' }] });
  mount({ clientOnly: true, initialCode: remoteCode });
  await screen.findByRole('button', { name: '连接服务' });
  expect(screen.getByText('service.example')).toBeTruthy();
  expect(request.mock.calls.map(([url]) => url)).toEqual([
    '/api/v1/connectors/devices/lan/remote-services'
  ]);
});

it('refuses a relay preview from a re-registered service at the same origin', async () => {
  request.mockImplementation(async (url: string) => {
    if (url.endsWith('/remote-services')) return { services: [relay] };
    if (url.endsWith('/status'))
      return { available: true, clientOnly: true, remoteAvailable: true, pairs: [] };
    if (url.endsWith('/preview'))
      return { remote: true, service: { ...relay, instanceId: 'replaced' } };
    throw new Error(url);
  });
  mount({ clientOnly: true, initialCode: remoteCode });
  await screen.findByText('两台设备需要选择同一个连接服务');
  expect(screen.queryByRole('button', { name: '确认连接' })).toBeNull();
  expect(request.mock.calls.some(([url]) => url.endsWith('/remote-join'))).toBe(false);
});

it('offers a device code and retries discovery after the local network becomes available', async () => {
  let interfaces = 0;
  request.mockImplementation(async (url: string) => {
    if (url.endsWith('/status')) return { pairs: [] };
    if (url.endsWith('/interfaces'))
      return {
        addresses:
          ++interfaces > 1
            ? [{ address: '192.0.2.20', interfaceName: 'en0', discoveryAvailable: true }]
            : []
      };
    if (url.endsWith('/scan')) return { candidates: [] };
    return {};
  });
  mount({ clientOnly: true, initialTab: 'nearby' });
  await screen.findByText(/允许 KeeCo 访问本地网络/);
  expect(screen.getByRole('button', { name: '使用连接码' })).toBeTruthy();
  fireEvent.click(screen.getByRole('button', { name: '重试' }));
  expect(await screen.findByRole('button', { name: '重新扫描' })).toBeTruthy();
  expect(request.mock.calls.filter(([url]) => url.endsWith('/scan'))).toHaveLength(1);
  expect(request.mock.calls.some(([url]) => url.endsWith('/join'))).toBe(false);
});

it('recovers an outgoing request without joining again and cancels only the pending record', async () => {
  request.mockImplementation(async (url: string) => {
    if (url.endsWith('/status'))
      return {
        available: true,
        pairs: [
          {
            id: pairId,
            peerDeviceId: peerId,
            label: '待核对电脑',
            state: 'pending',
            direction: 'outgoing',
            verificationCode: '12345 23456'
          }
        ]
      };
    if (url.endsWith('/preview'))
      return { deviceId: peerId, label: '待核对电脑', endpoint, expiresAt: '2030-01-01T00:00:00Z' };
    if (url.endsWith('/sync')) throw new Error('offline');
    return {};
  });
  mount({ clientOnly: true, initialCode: localCode });
  await screen.findByText('12345 23456');
  expect(screen.getByText('暂时无法确认配对状态')).toBeTruthy();
  fireEvent.click(screen.getByRole('button', { name: '取消请求' }));
  await waitFor(() => expect(closed).toHaveBeenCalledOnce());
  expect(request).toHaveBeenCalledWith('/api/v1/connectors/devices/lan/revoke', {
    method: 'POST',
    body: { pairingId: pairId }
  });
  expect(request.mock.calls.some(([url]) => url.endsWith('/join'))).toBe(false);
});
