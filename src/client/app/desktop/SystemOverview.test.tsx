import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { cleanup, render, screen, waitFor } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import { SystemOverview } from './SystemOverview';

const api = vi.hoisted(() => ({ get: vi.fn() }));
vi.mock('@keeco/shared/api', () => ({ apiGet: api.get }));
// The queue view has its own suite (shared/host/syncStatus.test.ts); here the
// hook is stubbed so the header test only asserts what it renders.
const syncView = vi.hoisted(() => ({
  value: { data: undefined } as
    | {
        data:
          | {
              summary: { label: string; tone: string; detail: string };
              detailLines: { label: string; tone: string; detail: string }[];
            }
          | undefined;
      }
    | undefined
}));
vi.mock('../../shared/host/syncStatus', () => ({
  useSyncStatusView: (identity: { tenantId?: string; userId?: string }, enabled: boolean) =>
    enabled && identity.tenantId && identity.userId ? syncView.value : { data: undefined }
}));
// The capability projection has its own suite (shared/host/localRuntimeStatus.test.ts).
const runtimeView = vi.hoisted(() => ({
  value: { data: undefined } as
    | {
        data:
          | {
              summary: { label: string; tone: string; detail: string };
              limitations: readonly { text: string }[];
              stage: 'data' | 'execution';
            }
          | undefined;
      }
    | undefined
}));
vi.mock('../../shared/host/localRuntimeStatus', () => ({
  useLocalRuntimeStatus: (enabled: boolean) => (enabled ? runtimeView.value : { data: undefined })
}));
// The connection view has its own suite (shared/host/connectionsStatus.test.ts).
const connectionsView = vi.hoisted(() => ({
  value: { data: undefined } as
    | {
        data:
          | {
              summary: { label: string; tone: string; detail: string };
              failureBanner: { label: string; tone: string; detail: string } | null;
              activeCount: number;
              total: number;
            }
          | undefined;
      }
    | undefined
}));
vi.mock('@keeco/plugins/connections/client/host/connectionsStatus', () => ({
  useConnections: (enabled: boolean) => (enabled ? connectionsView.value : { data: undefined })
}));
const clients: QueryClient[] = [];
function setup(
  signedIn = true,
  cached?: { ready: boolean },
  identity?: { tenantId: string; userId: string }
) {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  clients.push(client);
  if (cached) client.setQueryData(['system-readiness'], cached);
  render(
    <QueryClientProvider client={client}>
      <SystemOverview signedIn={signedIn} {...(identity ? { identity } : {})} />
    </QueryClientProvider>
  );
}
afterEach(() => {
  cleanup();
  for (const client of clients.splice(0)) client.clear();
  syncView.value = { data: undefined };
  runtimeView.value = { data: undefined };
  connectionsView.value = { data: undefined };
  vi.resetAllMocks();
  delete (globalThis as { keecoHost?: unknown }).keecoHost;
});

function hostStatus(overrides: {
  phase?: 'starting' | 'ready' | 'restarting' | 'stopped' | 'failed';
  vault?: 'available' | 'unavailable';
  restarts?: number;
  lastError?: { code: string; message: string } | null;
}) {
  return {
    version: 1 as const,
    app: { version: '0.0.0-test', platform: 'darwin', arch: 'arm64', packaged: false },
    backend: {
      phase: overrides.phase ?? 'ready',
      restarts: overrides.restarts ?? 0,
      lastError: overrides.lastError ?? null
    },
    vault: {
      state: overrides.vault ?? 'available',
      backend: 'os-keychain',
      keyCount: 1,
      reason: null
    },
    dataRoot: { label: '~/.keeco', custom: false, requiresRestart: false, locked: false },
    tray: { enabled: true, reason: null },
    capabilities: {
      localBackend: true,
      osKeychain: true,
      arbitraryFileSystem: false as const,
      shellExecution: false as const,
      backgroundService: false as const,
      secondCordisRuntime: false as const
    },
    updatedAt: new Date().toISOString()
  };
}

function installHost(status: ReturnType<typeof hostStatus>) {
  (globalThis as { keecoHost?: unknown }).keecoHost = {
    version: 1,
    getStatus: async () => status,
    onStatus: () => () => undefined
  };
}

it('does not imply a local host when the desktop bridge is absent', async () => {
  api.get.mockResolvedValue({ ready: true });
  setup();
  await screen.findByRole('status', { name: '服务状态：服务可用' });
  expect(screen.queryByRole('status', { name: /本机状态/ })).toBeNull();
});

it('reflects the managed backend and vault state from the host bridge', async () => {
  api.get.mockResolvedValue({ ready: true });
  installHost(hostStatus({ phase: 'ready', restarts: 2 }));
  setup();
  expect(
    await screen.findByRole('status', { name: '本机状态：本机服务已恢复（2 次重启）' })
  ).toBeTruthy();
});

it('reports an unavailable OS keychain without exposing key material', async () => {
  api.get.mockResolvedValue({ ready: true });
  installHost(hostStatus({ phase: 'ready', vault: 'unavailable' }));
  setup();
  expect(await screen.findByRole('status', { name: '本机状态：本机密钥不可用' })).toBeTruthy();
  expect(document.body.textContent).not.toContain('masterKey');
});

it('names a local service startup failure in the UI language without exposing its raw code', async () => {
  api.get.mockResolvedValue({ ready: true });
  installHost(
    hostStatus({
      phase: 'failed',
      lastError: {
        code: 'backend_start_timeout',
        message: 'The local backend did not become ready in time.'
      }
    })
  );
  setup();
  const chip = await screen.findByRole('status', { name: '本机状态：本机服务启动失败' });
  expect(chip.getAttribute('title')).toContain('打开工作区超时');
  expect(chip.getAttribute('title')).not.toContain('backend_start_timeout');
});

it('falls back to generic UI copy for an unknown startup failure code', async () => {
  api.get.mockResolvedValue({ ready: true });
  installHost(
    hostStatus({ phase: 'failed', lastError: { code: 'secret=/private/key', message: 'private' } })
  );
  setup();
  const chip = await screen.findByRole('status', { name: '本机状态：本机服务启动失败' });
  expect(chip.getAttribute('title')).not.toContain('secret');
  expect(chip.getAttribute('title')).not.toContain('/private/key');
});

it('checks the current readiness endpoint without opening the retired runtime socket', async () => {
  const socket = vi.spyOn(globalThis, 'WebSocket');
  try {
    api.get.mockResolvedValue({ ready: true });
    setup();
    expect(await screen.findByRole('status', { name: '服务状态：服务可用' })).toBeTruthy();
    expect(api.get).toHaveBeenCalledWith('/health/ready', { signal: expect.any(AbortSignal) });
    expect(socket).not.toHaveBeenCalled();
  } finally {
    socket.mockRestore();
  }
});

it('stops reporting availability when the next readiness check fails', async () => {
  api.get.mockRejectedValue(new Error('unavailable'));
  setup(true, { ready: true });
  expect(await screen.findByRole('status', { name: '服务状态：服务暂不可用' })).toBeTruthy();
  expect(screen.queryByRole('status', { name: '服务状态：服务可用' })).toBeNull();
});

it('does not check readiness or display cached availability while signed out', async () => {
  setup(false, { ready: true });
  await waitFor(() =>
    expect(screen.getByRole('status', { name: '服务状态：未登录' })).toBeTruthy()
  );
  expect(api.get).not.toHaveBeenCalled();
});

it('renders the server-owned sync queue only when the actor and view are known', async () => {
  api.get.mockResolvedValue({ ready: true });
  syncView.value = {
    data: {
      summary: {
        label: '同步 2 项待提交',
        tone: 'pending',
        detail: '按原顺序提交，遇到失败即停 · 墓碑 0 条'
      },
      detailLines: [
        {
          label: '待上传 · 会话 · session-0',
          tone: 'pending',
          detail: '本地修改已保存，联网后提交'
        }
      ]
    }
  };
  setup(true, undefined, { tenantId: 'tenant-a', userId: 'user-a' });
  expect(await screen.findByRole('status', { name: '同步状态：同步 2 项待提交' })).toBeTruthy();
  expect(screen.getByRole('status', { name: /同步状态/ }).getAttribute('title')).toContain(
    '遇到失败即停'
  );
});

it('shows no sync claim before the identity or view is available', async () => {
  api.get.mockResolvedValue({ ready: true });
  syncView.value = {
    data: {
      summary: { label: '同步已跟上', tone: 'ready', detail: '没有待提交改动' },
      detailLines: []
    }
  };
  setup();
  await screen.findByRole('status', { name: '服务状态：服务可用' });
  expect(screen.queryByRole('status', { name: /同步状态/ })).toBeNull();
});

it('renders the server capability limitations and their reasons', async () => {
  api.get.mockResolvedValue({ ready: true });
  runtimeView.value = {
    data: {
      summary: {
        label: '本地能力受限 2 项',
        tone: 'warning',
        detail: '模型：暂不可用（后续切片） · 备份维护：暂不可用（备份任务尚未建立）'
      },
      limitations: [
        { text: '模型：暂不可用（后续切片）' },
        { text: '备份维护：暂不可用（备份任务尚未建立）' }
      ],
      stage: 'data'
    }
  };
  setup();
  const chip = await screen.findByRole('status', { name: '本地能力：本地能力受限 2 项' });
  expect(chip.getAttribute('title')).toContain('备份任务尚未建立');
});

it('shows no capability claim when the projection is absent', async () => {
  api.get.mockResolvedValue({ ready: true });
  setup();
  await screen.findByRole('status', { name: '服务状态：服务可用' });
  expect(screen.queryByRole('status', { name: /本地能力/ })).toBeNull();
});

it('renders an actual stale same-disk recovery point without presenting it as an offsite backup', async () => {
  const { describeLocalRuntime, parseLocalRuntimeStatus } = await vi.importActual<
    typeof import('../../shared/host/localRuntimeStatus')
  >('../../shared/host/localRuntimeStatus');
  const point = Date.UTC(2026, 9, 1);
  const display = describeLocalRuntime(
    parseLocalRuntimeStatus({
      mode: 'personal-local',
      stage: 'data',
      capabilities: [{ domain: 'maintenance', state: 'available' }],
      maintenance: {
        diskScope: 'same-disk',
        lastRecoveryPointAt: point,
        recoveryPoints: 1,
        intervalMs: 21600000,
        nextSweepAt: null,
        staleAfterMs: 86400000,
        retention: { maxSnapshots: 8, maxAgeMs: 1209600000 },
        lastError: null
      }
    }),
    point + 86400001
  );
  runtimeView.value = { data: display };
  api.get.mockResolvedValue({ ready: true });
  setup();
  const status = await screen.findByRole('status', { name: /本地能力：.*备份过期/ });
  expect(status.getAttribute('title')).toContain(display.maintenance!.lastRecoveryPointText);
  expect(status.getAttribute('title')).toContain('同盘');
  expect(status.getAttribute('title')).toContain('超过 1 天未备份');
  expect(status.getAttribute('title')).not.toContain('异地');
});

it('names a failing source as its own scope, never a global sign-out', async () => {
  api.get.mockResolvedValue({ ready: true });
  connectionsView.value = {
    data: {
      summary: { label: '1 个来源需要处理', tone: 'warning', detail: '共 2 个来源 · 1 个可用' },
      failureBanner: {
        label: '受限设备「会议室屏」已撤销授权',
        tone: 'warning',
        detail: '仅影响这些来源；其他 1 个来源与本机数据不受影响'
      },
      activeCount: 1,
      total: 2
    }
  };
  setup();
  const chip = await screen.findByRole('status', { name: '连接来源：1 个来源需要处理' });
  expect(chip.getAttribute('title')).toContain('会议室屏');
  expect(chip.getAttribute('title')).not.toMatch(/登出|未登录/u);
});

it('shows no connection claim when the route is absent', async () => {
  api.get.mockResolvedValue({ ready: true });
  setup();
  await screen.findByRole('status', { name: '服务状态：服务可用' });
  expect(screen.queryByRole('status', { name: /连接来源/ })).toBeNull();
});
