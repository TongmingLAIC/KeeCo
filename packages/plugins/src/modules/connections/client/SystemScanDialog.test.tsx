import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { MemoryRouter } from 'react-router-dom';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { SystemScanDialog } from './SystemScanDialog';
import {
  deviceConnectionCard,
  gatewayKeyTransferCode,
  peerConnectionReference,
  serviceConnectionCard
} from '@keeco/contracts';
const request = vi.hoisted(() => vi.fn());
vi.mock('@keeco/shared/api/client', () => ({ apiRequest: request }));
const encode = (value: unknown) =>
  btoa(JSON.stringify(value)).replace(/=/g, '').replace(/\+/g, '-').replace(/\//g, '_');
const accountCode = `keeco-connect:${encode({ version: 1, origin: 'https://company.example', code: 'short-lived-secret' })}`;
const peerCode = encode({
  version: 1,
  invitationId: '019f5aa0-1234-7000-8000-123456789abc',
  deviceId: '019f5aa0-1234-7000-8000-123456789abd',
  secret: 'x'.repeat(43),
  certificate: 'c'.repeat(220),
  endpoint: 'https://192.168.1.2:9000',
  expiresAt: '2030-01-01T00:00:00.000Z',
  label: 'Work PC'
});
const scan = vi.fn(),
  cancel = vi.fn();
const mount = (camera = false) =>
  render(
    <QueryClientProvider
      client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}
    >
      <SystemScanDialog open onClose={vi.fn()} startCamera={camera} />
    </QueryClientProvider>
  );
const paste = (value: string) => {
  fireEvent.change(screen.getByLabelText('二维码内容'), { target: { value } });
  fireEvent.click(screen.getByRole('button', { name: '继续' }));
};
beforeEach(() => {
  request.mockReset();
  request.mockImplementation(async (path: string) =>
    path === '/api/v1/account/connection' ? { mode: 'local', connections: [] } : undefined
  );
  scan.mockReset();
  cancel.mockReset();
  Object.defineProperty(window, '__keecoCodeScanner', {
    configurable: true,
    value: { scan, cancel }
  });
});
afterEach(() => {
  vi.unstubAllGlobals();
  delete (window as unknown as { __keecoCodeScanner?: unknown }).__keecoCodeScanner;
});
const gateway = {
  version: 1 as const,
  origin: 'https://gateway.example',
  name: '我的手机',
  ticket: 'x'.repeat(43),
  expiresAt: new Date(Date.now() + 120_000).toISOString()
};
it('requires confirmation before the phone imports a gateway key and offers model selection', async () => {
  vi.stubGlobal('__keecoNativeBridge', { request: vi.fn() });
  scan.mockResolvedValue({ status: 'scanned', value: gatewayKeyTransferCode(gateway) });
  request.mockResolvedValue({ data: { id: 'provider-a' } });
  render(
    <MemoryRouter>
      <QueryClientProvider client={new QueryClient()}>
        <SystemScanDialog open onClose={vi.fn()} />
      </QueryClientProvider>
    </MemoryRouter>
  );
  await screen.findByText(gateway.origin);
  expect(screen.getByText(gateway.name)).toBeTruthy();
  expect(document.body.textContent).not.toContain(gateway.ticket);
  expect(request).not.toHaveBeenCalled();
  fireEvent.click(screen.getByRole('button', { name: '确认添加' }));
  const link = await screen.findByRole('link', { name: '选择模型' });
  expect(link.getAttribute('href')).toBe(
    '/settings/models?tab=services&provider=provider-a&add=model'
  );
  expect(request).toHaveBeenCalledOnce();
  expect(request).toHaveBeenCalledWith('/api/self/v1/maas/providers/import-gateway-key', {
    method: 'POST',
    body: {
      origin: gateway.origin,
      name: 'KeeCo · 我的手机',
      ticket: gateway.ticket,
      providerKey: expect.stringMatching(/^setup-[0-9a-f]{32}$/)
    }
  });
});
it('keeps expired codes and web-only scans out of the import path', async () => {
  const view = mount();
  paste(gatewayKeyTransferCode(gateway));
  await screen.findByText('请使用 KeeCo 手机端的「扫一扫」添加 API Key。');
  view.unmount();
  vi.stubGlobal('__keecoNativeBridge', { request: vi.fn() });
  mount();
  paste(gatewayKeyTransferCode({ ...gateway, expiresAt: new Date(0).toISOString() }));
  await screen.findByText('二维码已过期或已使用，请在网页上重新生成。');
  expect(screen.queryByRole('button', { name: '确认添加' })).toBeNull();
  expect(request).not.toHaveBeenCalled();
});
it('scans and previews an account but consumes it only after explicit confirmation', async () => {
  scan.mockResolvedValue({ status: 'scanned', value: accountCode });
  request.mockImplementation(async (path: string) =>
    path === '/api/v1/account/connection'
      ? { mode: 'local', connections: [] }
      : path.endsWith('/preview')
        ? {
            accountId: 'authority-account',
            displayName: '我的账号',
            baseUrl: 'https://company.example',
            expiresAt: '2030-01-01T00:00:00Z'
          }
        : { connected: true }
  );
  mount(true);
  await screen.findByText('我的账号');
  expect(request).toHaveBeenCalledTimes(2);
  fireEvent.click(screen.getByRole('button', { name: '确认连接' }));
  await screen.findByText('账号已连接');
  expect(request).toHaveBeenCalledWith('/api/v1/account/connection/connect', {
    method: 'POST',
    body: { authorizationCode: accountCode, confirmAccountId: 'authority-account' }
  });
});
it('does not contact services for cancelled or unknown QR results', async () => {
  scan.mockResolvedValue({ status: 'cancelled' });
  mount(true);
  await waitFor(() => expect(scan).toHaveBeenCalledTimes(1));
  expect(request).not.toHaveBeenCalled();
  fireEvent.click(screen.getByRole('button', { name: '粘贴内容' }));
  paste('https://unrelated.example/');
  await screen.findByText('暂不支持此二维码');
  expect(request).not.toHaveBeenCalled();
});
it.each([
  { camera: true, paired: false },
  { camera: false, paired: false },
  { camera: true, paired: true },
  { camera: false, paired: true }
])(
  'waits for native capabilities before routing a remote device code (camera=$camera, paired=$paired)',
  async ({ camera, paired }) => {
    const service = {
      id: '019a1234-0000-7000-8000-000000000104',
      baseUrl: 'https://service.example',
      instanceId: '019a1234-0000-7000-8000-000000000105'
    };
    const code = peerConnectionReference({
      endpoint: service.baseUrl,
      fingerprint: 'ab'.repeat(32),
      secret: 'a'.repeat(43),
      relay: {
        invitationId: '019a1234-0000-7000-8000-000000000106',
        deviceId: '019a1234-0000-7000-8000-000000000107',
        ticket: 'b'.repeat(43)
      }
    });
    const deviceId = '019a1234-0000-7000-8000-000000000108';
    const pairingId = '019a1234-0000-7000-8000-000000000109';
    request.mockImplementation(async (url: string) => {
      if (url.endsWith('/status'))
        return {
          available: true,
          clientOnly: true,
          remoteAvailable: true,
          pairs: paired
            ? [
                {
                  id: pairingId,
                  peerDeviceId: deviceId,
                  fingerprint: 'ab'.repeat(32),
                  state: 'paired',
                  acknowledged: true,
                  connectionMode: 'lan-only'
                }
              ]
            : []
        };
      if (url.endsWith('/remote-services')) return { services: [service] };
      if (url.endsWith('/remote-join')) return { pairingId };
      if (url.endsWith('/preview'))
        return {
          label: '家里的电脑',
          remote: true,
          service,
          deviceId,
          fingerprint: 'ab'.repeat(32),
          expiresAt: '2030-01-01T00:00:00Z'
        };
      throw new Error(url);
    });
    scan.mockResolvedValue({ status: 'scanned', value: code });
    mount(camera);
    if (!camera) paste(code);
    await screen.findByText('家里的电脑');
    expect(request.mock.calls.filter(([url]) => url.endsWith('/preview'))).toEqual([
      [
        '/api/v1/connectors/devices/lan/preview',
        { method: 'POST', body: { code, connectionId: service.id } }
      ]
    ]);
    expect(screen.queryByText('让对方连接')).toBeNull();
    expect(request.mock.calls.some(([url]) => url.endsWith('/remote-join'))).toBe(false);
    if (paired) {
      fireEvent.click(screen.getByRole('button', { name: '恢复跨网络连接' }));
      await screen.findByText('跨网络连接已恢复');
      expect(request).toHaveBeenCalledWith('/api/v1/connectors/devices/lan/remote-join', {
        method: 'POST',
        body: { code, connectionId: service.id, ttlSeconds: 3600 }
      });
    } else expect(screen.getByRole('button', { name: '确认连接' })).toBeTruthy();
  }
);
it('recognizes a public agent card without contacting it or granting access', async () => {
  const agentId = '019f5aa0-1234-7000-8000-123456789abd';
  const link = 'https://publisher.example/api/public/v1/agent-cards/' + agentId + '/card.json';
  mount();
  paste(link + '#token=private');
  await screen.findByText('暂不支持此二维码');
  paste(link);
  expect((await screen.findByRole('link', { name: '查看名片' })).getAttribute('href')).toBe(
    'https://publisher.example/agent-cards/' + agentId
  );
  expect(request).not.toHaveBeenCalled();
});
it('keeps manual recovery available after camera permission denial', async () => {
  scan.mockRejectedValue(new Error('camera_denied'));
  mount(true);
  await screen.findByText(/相机权限未开启/);
  fireEvent.click(screen.getByRole('button', { name: '粘贴内容' }));
  expect(screen.getByLabelText('二维码内容')).toBeTruthy();
  expect(request).not.toHaveBeenCalled();
});
it('keeps the code and error after a failed preview and permits retry', async () => {
  request.mockRejectedValueOnce(new Error('授权码已过期')).mockResolvedValueOnce({
    accountId: 'id',
    displayName: '新账号',
    baseUrl: 'https://company.example',
    expiresAt: '2030-01-01T00:00:00Z'
  });
  mount();
  paste(accountCode);
  await screen.findByText('授权码已过期');
  expect(screen.queryByLabelText('二维码内容')).toBeNull();
  fireEvent.click(screen.getByRole('button', { name: '重试' }));
  await screen.findByText('新账号');
});
it('previews without network mutation and prepares the matching network only on confirmation', async () => {
  let enabled = false;
  request.mockImplementation(async (path: string) => {
    if (path.endsWith('/status'))
      return { available: true, listener: enabled ? 'listening' : 'off', device: null, pairs: [] };
    if (path.endsWith('/prepare')) {
      enabled = true;
      return {};
    }
    if (path.endsWith('/preview'))
      return {
        label: 'Work PC',
        endpoint: 'https://192.168.1.2:9000',
        fingerprint: 'verified-fingerprint',
        expiresAt: '2030-01-01T00:00:00Z'
      };
    return { pairingId: 'pending-pair' };
  });
  mount();
  paste(peerCode);
  await screen.findByText('Work PC');
  expect(screen.queryByText('verified-fingerprint')).toBeNull();
  expect(enabled).toBe(false);
  expect(screen.queryByRole('combobox')).toBeNull();
  expect(screen.queryByRole('button', { name: '开启并继续' })).toBeNull();
  expect(request.mock.calls.some(([path]) => String(path).endsWith('/join'))).toBe(false);
  fireEvent.click(screen.getByRole('button', { name: '确认连接' }));
  await screen.findByText('配对申请已发送，请在对方设备确认。');
  expect(enabled).toBe(true);
  expect(request).toHaveBeenCalledWith('/api/v1/connectors/devices/lan/prepare', {
    method: 'POST',
    body: { code: peerCode }
  });
});
it('routes enterprise invitations through login and existing host authorization instead of binding the issuer account', async () => {
  request.mockImplementation(async (path: string) =>
    path === '/api/v1/account/connection'
      ? { mode: 'local', connections: [] }
      : path.endsWith('/start')
        ? {
            userCode: 'ABCD-1234-EFGH-5678',
            verificationUrl: 'https://company.example/device/authorize',
            expiresAt: '2030-01-01T00:00:00Z'
          }
        : { state: 'pending' }
  );
  mount();
  paste('https://company.example/device/authorize#enterprise=ABCD-EFGH-JKMN');
  const link = await screen.findByRole('link', { name: '登录并确认' });
  expect(link.getAttribute('href')).toBe(
    'https://company.example/device/authorize#code=ABCD-1234-EFGH-5678&enterprise=ABCD-EFGH-JKMN'
  );
});

const readyPeer = {
  available: true,
  listener: 'listening',
  device: { deviceId: 'own-device', label: '手机' },
  pairs: []
};
const devicePreview = {
  label: 'Work PC',
  fingerprint: 'verified-fingerprint',
  endpoint: 'https://192.168.1.2:9000',
  expiresAt: '2030-01-01T00:00:00Z'
};
const existingConnection = {
  id: 'connection',
  accountId: 'own-account',
  baseUrl: 'https://company.example',
  state: 'connected',
  availability: 'available'
};
it('skips account authorization when the phone already has the service and waits for device confirmation', async () => {
  let joined = false;
  request.mockImplementation(async (path: string) => {
    if (path === '/api/v1/account/connection')
      return { mode: 'local', connections: [existingConnection] };
    if (path.endsWith('/status'))
      return {
        ...readyPeer,
        pairs: joined
          ? [
              {
                id: 'pair',
                peerDeviceId: '019f5aa0-1234-7000-8000-123456789abd',
                ...devicePreview,
                state: 'paired',
                acknowledged: true
              }
            ]
          : []
      };
    if (path.endsWith('/preview')) return devicePreview;
    if (path.endsWith('/join')) {
      joined = true;
      return { pairingId: 'pair' };
    }
    return {};
  });
  mount();
  paste(deviceConnectionCard(peerCode, 'https://company.example'));
  await screen.findByText('Work PC');
  expect(screen.queryByRole('checkbox')).toBeNull();
  fireEvent.click(screen.getByRole('button', { name: '确认连接' }));
  await screen.findByText('设备已配对');
  expect(request.mock.calls.some(([path]) => path.endsWith('/start'))).toBe(false);
  expect(request.mock.calls.filter(([path]) => path.endsWith('/join'))).toHaveLength(1);
});
it('continues the same peer pairing after the phone authorizes the computer service', async () => {
  let authorized = false;
  request.mockImplementation(async (path: string) => {
    if (path === '/api/v1/account/connection') return { mode: 'local', connections: [] };
    if (path.endsWith('/authorization/start'))
      return {
        userCode: 'ABCD-1234-EFGH-5678',
        verificationUrl: 'https://company.example/device/authorize',
        expiresAt: '2030-01-01T00:00:00Z'
      };
    if (path.endsWith('/authorization/status'))
      return { state: authorized ? 'connected' : 'pending' };
    if (path.endsWith('/lan/status')) return readyPeer;
    if (path.endsWith('/preview')) return devicePreview;
    if (path.endsWith('/join')) return { pairingId: 'pair' };
    return {};
  });
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  render(
    <QueryClientProvider client={client}>
      <SystemScanDialog open startCamera={false} onClose={vi.fn()} />
    </QueryClientProvider>
  );
  paste(deviceConnectionCard(peerCode, 'https://company.example'));
  await screen.findByRole('checkbox', { name: /同时连接账号/ });
  fireEvent.click(screen.getByRole('button', { name: '确认连接' }));
  expect((await screen.findByRole('link', { name: '登录并确认' })).getAttribute('href')).toContain(
    'https://company.example/device/authorize#code='
  );
  expect(request.mock.calls.some(([path]) => path.endsWith('/join'))).toBe(false);
  authorized = true;
  await client.invalidateQueries({ queryKey: ['device-authorization-status'] });
  await screen.findByText('配对申请已发送，请在对方设备确认。');
  expect(request.mock.calls.filter(([path]) => path.endsWith('/join'))).toHaveLength(1);
  expect(request.mock.calls.filter(([path]) => path.endsWith('/start'))).toHaveLength(1);
});
it('does not duplicate an existing pair or a connected service', async () => {
  request.mockImplementation(async (path: string) =>
    path === '/api/v1/account/connection'
      ? { mode: 'local', connections: [existingConnection] }
      : path.endsWith('/preview')
        ? devicePreview
        : {
            ...readyPeer,
            pairs: [
              {
                id: 'existing-pair',
                peerDeviceId: '019f5aa0-1234-7000-8000-123456789abd',
                ...devicePreview,
                state: 'paired',
                acknowledged: true
              }
            ]
          }
  );
  const view = mount();
  paste(deviceConnectionCard(peerCode));
  await screen.findByText('设备已配对');
  expect(request.mock.calls.some(([path]) => path.endsWith('/join'))).toBe(false);
  view.unmount();
  request.mockClear();
  mount();
  paste(serviceConnectionCard('https://company.example'));
  await screen.findByText('账号已连接');
  expect(request).toHaveBeenCalledTimes(1);
});
it('opens an enterprise invitation without reauthorizing an already connected service', async () => {
  request.mockResolvedValue({ mode: 'local', connections: [existingConnection] });
  mount();
  paste('https://company.example/device/authorize#enterprise=ABCD-EFGH-JKMN');
  expect(
    (await screen.findByRole('link', { name: '打开企业邀请' })).getAttribute('href')
  ).toContain('#enterprise=ABCD-EFGH-JKMN');
  expect(request).toHaveBeenCalledTimes(1);
});
it('recovers a pending pair and shows a refusal without submitting another join', async () => {
  let calls = 0;
  request.mockImplementation(async (path: string) =>
    path.endsWith('/status')
      ? {
          ...readyPeer,
          pairs: [
            {
              id: 'pending-pair',
              peerDeviceId: '019f5aa0-1234-7000-8000-123456789abd',
              state: ++calls === 1 ? 'pending' : 'rejected'
            }
          ]
        }
      : {}
  );
  mount();
  paste(peerCode);
  await screen.findByText('对方未同意连接');
  fireEvent.click(screen.getByRole('button', { name: '更换连接码' }));
  expect((screen.getByLabelText('二维码内容') as HTMLTextAreaElement).value).toBe(peerCode);
  expect(request.mock.calls.some(([path]) => path.endsWith('/join'))).toBe(false);
});
it('can add a service after the devices are already paired without repeating device approval', async () => {
  let authorized = false;
  request.mockImplementation(async (path: string) => {
    if (path === '/api/v1/account/connection') return { mode: 'local', connections: [] };
    if (path.endsWith('/authorization/start'))
      return {
        userCode: 'ABCD-1234-EFGH-5678',
        verificationUrl: 'https://company.example/device/authorize',
        expiresAt: '2030-01-01T00:00:00Z'
      };
    if (path.endsWith('/authorization/status'))
      return { state: authorized ? 'connected' : 'pending' };
    if (path.endsWith('/lan/status'))
      return {
        ...readyPeer,
        pairs: [
          {
            id: 'existing-pair',
            peerDeviceId: '019f5aa0-1234-7000-8000-123456789abd',
            ...devicePreview,
            state: 'paired',
            acknowledged: true
          }
        ]
      };
    throw new Error(`Unexpected request ${path}`);
  });
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  render(
    <QueryClientProvider client={client}>
      <SystemScanDialog open startCamera={false} onClose={vi.fn()} />
    </QueryClientProvider>
  );
  paste(deviceConnectionCard(peerCode, 'https://company.example'));
  await screen.findByRole('link', { name: '登录并确认' });
  authorized = true;
  await client.invalidateQueries({ queryKey: ['device-authorization-status'] });
  await screen.findByText('设备已配对');
  expect(
    request.mock.calls.some(([path]) => path.endsWith('/join') || path.endsWith('/preview'))
  ).toBe(false);
});

it('keeps a failed automatic network preparation recoverable without requiring network fields', async () => {
  let offline = true;
  request.mockImplementation(async (path: string) => {
    if (path.endsWith('/lan/status')) return readyPeer;
    if (path.endsWith('/prepare')) {
      if (offline) throw new Error('请让两台设备连接同一个 Wi-Fi 后重试。');
      return readyPeer;
    }
    if (path.endsWith('/preview')) return devicePreview;
    if (path.endsWith('/join')) return { pairingId: 'retry-pair' };
    return {};
  });
  mount();
  paste(peerCode);
  await screen.findByText('Work PC');
  fireEvent.click(screen.getByRole('button', { name: '确认连接' }));
  await screen.findByText('请让两台设备连接同一个 Wi-Fi 后重试。');
  expect(screen.queryByRole('combobox')).toBeNull();
  expect(request.mock.calls.some(([path]) => path.endsWith('/join'))).toBe(false);
  offline = false;
  fireEvent.click(screen.getByRole('button', { name: '确认连接' }));
  await screen.findByText('配对申请已发送，请在对方设备确认。');
  expect(request.mock.calls.filter(([path]) => path.endsWith('/join')).length).toBe(1);
});
