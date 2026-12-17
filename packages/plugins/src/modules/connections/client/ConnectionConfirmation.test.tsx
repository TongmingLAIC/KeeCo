import { fireEvent, render, screen } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { MemoryRouter } from 'react-router-dom';
import { expect, it, vi } from 'vitest';
import { ConnectionConfirmation } from './ConnectionConfirmation';
const request = vi.hoisted(() => vi.fn());
vi.mock('@keeco/shared/api/client', () => ({ apiRequest: request }));

it('shows the host verification digits on the scanning device while awaiting approval', async () => {
  request.mockImplementation(async (path: string) =>
    path.endsWith('/status')
      ? {
          available: true,
          device: { deviceId: 'local' },
          pairs: [
            {
              id: 'pair',
              peerDeviceId: 'remote',
              state: 'pending',
              verificationCode: '12345 23456 34567 45678 56789'
            }
          ]
        }
      : {}
  );
  render(
    <QueryClientProvider
      client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}
    >
      <ConnectionConfirmation
        open
        onClose={() => {}}
        onRescan={() => {}}
        connection={{
          kind: 'device',
          code: 'invitation',
          deviceId: 'remote',
          label: '电脑',
          expiresAt: '2030-01-01T00:00:00Z'
        }}
      />
    </QueryClientProvider>
  );
  expect(await screen.findByText('12345 23456 34567 45678 56789')).toBeTruthy();
  expect(request.mock.calls.some(([path]) => path.endsWith('/decide'))).toBe(false);
  expect(request.mock.calls.some(([path]) => path.endsWith('/join'))).toBe(false);
});

it.each(['local', 'remote'])(
  'resolves a compact code before detecting self or an existing pair (%s)',
  async (deviceId) => {
    request.mockReset();
    request.mockImplementation(async (path: string) =>
      path.endsWith('/status')
        ? {
            available: true,
            device: { deviceId: 'local' },
            pairs: [{ id: 'pair', peerDeviceId: 'remote', state: 'paired', acknowledged: true }]
          }
        : path.endsWith('/preview')
          ? { deviceId, label: '电脑', expiresAt: '2030-01-01T00:00:00Z' }
          : {}
    );
    render(
      <QueryClientProvider
        client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}
      >
        <ConnectionConfirmation
          open
          onClose={() => {}}
          onRescan={() => {}}
          connection={{ kind: 'device', code: 'compact-invitation' }}
        />
      </QueryClientProvider>
    );
    expect(
      await screen.findByText(deviceId === 'local' ? '这是本机名片' : '设备已配对')
    ).toBeTruthy();
    expect(request.mock.calls.some(([path]) => path.endsWith('/preview'))).toBe(true);
    expect(request.mock.calls.some(([path]) => path.endsWith('/join'))).toBe(false);
  }
);

it('opens the verified device sessions from the mobile pairing result', async () => {
  vi.stubGlobal('matchMedia', (query: string) => ({
    matches: query.includes('max-width: 767px'),
    addListener: vi.fn(),
    removeListener: vi.fn(),
    addEventListener: vi.fn(),
    removeEventListener: vi.fn()
  }));
  request.mockReset();
  request.mockImplementation(async (path: string) =>
    path.endsWith('/status')
      ? {
          available: true,
          device: { deviceId: 'local' },
          pairs: [{ id: 'pair', peerDeviceId: 'verified', state: 'paired', acknowledged: true }]
        }
      : { deviceId: 'verified', label: '工作室 Mac', expiresAt: '2030-01-01T00:00:00Z' }
  );
  try {
    render(
      <QueryClientProvider client={new QueryClient()}>
        <MemoryRouter>
          <ConnectionConfirmation
            open
            onClose={() => {}}
            connection={{ kind: 'device', code: 'compact-invitation', label: 'unverified' }}
          />
        </MemoryRouter>
      </QueryClientProvider>
    );
    const link = await screen.findByRole('link', { name: '查看设备会话' });
    expect(link.getAttribute('href')).toBe('/?homeDevice=verified');
    expect(screen.getByText('工作室 Mac')).toBeTruthy();
    expect(screen.queryByText('unverified')).toBeNull();
  } finally {
    vi.unstubAllGlobals();
  }
});

it('resumes a paired request until the other device acknowledges it', async () => {
  request.mockImplementation(async (path: string) =>
    path.endsWith('/status')
      ? {
          available: true,
          device: { deviceId: 'local' },
          pairs: [
            {
              id: 'p',
              peerDeviceId: 'remote',
              direction: 'incoming',
              state: 'paired',
              acknowledged: false
            }
          ]
        }
      : {}
  );
  render(
    <QueryClientProvider client={new QueryClient()}>
      <ConnectionConfirmation
        open
        onClose={() => {}}
        onRescan={() => {}}
        connection={{
          kind: 'device',
          code: 'invitation',
          deviceId: 'remote',
          expiresAt: '2030-01-01T00:00:00Z'
        }}
      />
    </QueryClientProvider>
  );
  expect(await screen.findByText('等待另一台设备确认完成…')).toBeTruthy();
  expect(screen.queryByText('设备已配对')).toBeNull();
  expect(request.mock.calls.some(([path]) => path.endsWith('/join'))).toBe(false);
});

it('confirms an address change and reuses the original pairing before reporting recovery', async () => {
  request.mockReset();
  const existing = {
    id: 'same-pair',
    peerDeviceId: 'remote',
    fingerprint: 'same-cert',
    endpoint: 'https://192.168.1.9:1111',
    state: 'paired',
    acknowledged: true
  };
  request.mockImplementation(async (path: string) => {
    if (path.endsWith('/status'))
      return { available: true, device: { deviceId: 'local' }, pairs: [existing] };
    if (path.endsWith('/preview'))
      return {
        deviceId: 'remote',
        fingerprint: 'same-cert',
        label: '电脑',
        endpoint: 'https://192.168.1.9:2222',
        expiresAt: '2030-01-01T00:00:00Z'
      };
    if (path.endsWith('/join')) return { pairingId: 'same-pair' };
    return {};
  });
  render(
    <QueryClientProvider client={new QueryClient()}>
      <ConnectionConfirmation
        open
        onClose={() => {}}
        onRescan={() => {}}
        connection={{
          kind: 'device',
          code: 'fresh-code',
          deviceId: 'remote',
          expiresAt: '2030-01-01T00:00:00Z'
        }}
      />
    </QueryClientProvider>
  );
  const update = await screen.findByRole('button', { name: '更新连接地址' });
  expect(request.mock.calls.some(([path]) => path.endsWith('/join'))).toBe(false);
  fireEvent.click(update);
  expect(await screen.findByText('设备连接已恢复')).toBeTruthy();
  expect(request.mock.calls.filter(([path]) => path.endsWith('/join'))).toHaveLength(1);
});
