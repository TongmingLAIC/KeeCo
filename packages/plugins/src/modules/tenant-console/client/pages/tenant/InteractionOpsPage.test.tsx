import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { MemoryRouter } from 'react-router-dom';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { ApiError } from '@keeco/shared/api/errors';
import InteractionOpsPage from './InteractionOpsPage';
import type { InteractionOpsStatus } from '@keeco/shared/api/interactions';

/**
 * WP12 步骤 5 运维页 —— 渲染契约：真实数据面（权限归属/健康/容量/事件）
 * 来自 GET /ops/status；请求失败时诚实呈现错误，绝不渲染“一切正常”。
 */

const statusApi = vi.hoisted(() => ({ status: vi.fn(), gates: vi.fn() }));

vi.mock('@keeco/shared/api/interactions', () => ({
  interactionOpsApi: { status: (...args: unknown[]) => statusApi.status(...args) },
  computerUseApi: { status: (...args: unknown[]) => statusApi.gates(...args) }
}));

vi.mock('@keeco/shared/hooks', () => ({
  useMembersGovernance: () => ({
    data: {
      members: [
        {
          id: 'user-1',
          accountId: '0192f6a1-bbbb-7d4e-8a2c-4d5e6f7a8392',
          email: 'lin@example.com',
          displayName: '林晓'
        }
      ],
      teams: []
    }
  })
}));

const healthyStatus: InteractionOpsStatus = {
  sweep: {
    sweepEnabled: true,
    intervalMs: 60_000,
    orphanGraceMs: 600_000,
    providerComposed: true,
    lastScanAt: '2026-10-16T04:00:00Z',
    lastScan: {
      expiredLeases: 1,
      quiescentPendingSurfaces: 0,
      archivedOperations: 2,
      unknownOperations: 0,
      settledFromJournal: 0
    },
    lastReapAt: '2026-10-16T04:00:00Z',
    lastReap: {
      candidates: 3,
      reaped: 2,
      quarantined: 1,
      skipped: [{ resourceId: 'r-3', reason: 'lease-live' }]
    },
    lastFailure: null
  },
  capacity: {
    nodeId: '0192f6a1-2b3c-7d4e-8a2c-4d5e6f7a8390',
    maxLive: 8,
    live: 2,
    countedStatuses: ['provisioning', 'ready', 'active', 'draining', 'quarantined']
  },
  resources: {
    counts: [
      { status: 'ready', count: 1 },
      { status: 'quarantined', count: 1 }
    ],
    live: [
      {
        resourceId: '0192f6a1-aaaa-7d4e-8a2c-4d5e6f7a8391',
        kind: 'browser',
        status: 'quarantined',
        statusReason: 'cleanup-leftovers:process p-2',
        ownerAccountId: '0192f6a1-bbbb-7d4e-8a2c-4d5e6f7a8392',
        workspaceId: '0192f6a1-cccc-7d4e-8a2c-4d5e6f7a8393',
        createdAt: '2026-10-16T03:00:00Z',
        updatedAt: '2026-10-16T04:00:00Z'
      }
    ]
  },
  operations: { counts: [{ state: 'settled', count: 5 }] },
  events: [
    { name: 'resource.reaped', level: 'warn', message: 'r-1 closed', time: '2026-10-16T04:00:00Z' }
  ]
};

const grantedGates = {
  configured: true,
  driver: {
    binaryPath: '/opt/keeco/cua-driver',
    version: '1',
    sha256: 'a'.repeat(64),
    verified: true,
    failure: null
  },
  composed: true,
  capabilities: {
    providerId: 'cua',
    providerVersion: '1',
    surfaceKinds: ['native-window'],
    observationModes: ['image'],
    actions: ['pointer'],
    platform: { os: 'macos', arch: 'arm64' },
    permissionStates: [
      { permission: 'accessibility', state: 'granted' },
      { permission: 'screen_capture', state: 'granted' }
    ],
    available: true
  },
  probeError: null,
  gates: {
    driver: 'verified' as const,
    reachability: 'reachable' as const,
    keecoAuthorization: 'granted' as const,
    osAuthorization: 'granted' as const
  }
};

function openPage() {
  statusApi.gates.mockResolvedValue(grantedGates);
  const client = new QueryClient();
  return render(
    <QueryClientProvider client={client}>
      <MemoryRouter>
        <InteractionOpsPage />
      </MemoryRouter>
    </QueryClientProvider>
  );
}

describe('TenantInteractionOpsPage (WP12 step 5 ops page)', () => {
  afterEach(() => {
    cleanup();
    statusApi.status.mockReset();
    statusApi.gates.mockReset();
  });

  it('renders the live 权限归属 row with its quarantine reason, capacity and sweep facts', async () => {
    statusApi.status.mockResolvedValue(healthyStatus);
    openPage();
    await waitFor(() => expect(screen.getByText('浏览器资源')).toBeDefined());
    expect(screen.getByText('林晓')).toBeDefined();
    await screen.findByText('已授权');
    // 归属渲染：隔离原因可见（A20 —— 残留不视为释放），并按界面语言命名。
    expect(screen.getByText('清理残留：process p-2')).toBeDefined();
    expect(screen.queryByText(/cleanup-leftovers/)).toBeNull();
    // 容量与收割事实。
    expect(screen.getByText('隔离资源仍计入容量')).toBeDefined();
    expect(screen.getByText('已通过')).toBeDefined();
    expect(screen.getByText('可达')).toBeDefined();
    expect(screen.getByText('已授权')).toBeDefined();
    expect(screen.getByText('已授予')).toBeDefined();
    fireEvent.click(screen.getByText(/每 60 秒/));
    expect(screen.getByText('就绪 1 · 隔离 1')).toBeDefined();
    expect(screen.getByText(/候选 3 · 回收 2 ·/)).toBeDefined();
    expect(screen.getByTitle('resource.reaped')).toBeDefined();
  });

  it('dates the last reap and names the resources it skipped', async () => {
    statusApi.status.mockResolvedValue(healthyStatus);
    openPage();
    await screen.findByText('已授权');
    // The scan block dates lastScanAt; the reap block must keep its own time and
    // the resources it deliberately skipped, not just the reaped counts.
    fireEvent.click(screen.getByText('最近一次清扫结果'));
    expect(screen.getByText(/r-3/)).toBeDefined();
    expect(screen.getByText(/r-3 · 租约有效/)).toBeDefined();
    expect(document.querySelector('time[datetime="2026-10-16T04:00:00Z"]')).not.toBeNull();
  });

  it('names every reap skip reason instead of leaking its raw code', async () => {
    statusApi.status.mockResolvedValue({
      ...healthyStatus,
      sweep: {
        ...healthyStatus.sweep,
        lastReap: {
          ...healthyStatus.sweep.lastReap!,
          skipped: [
            { resourceId: 'r-1', reason: 'quiescent-pending' },
            { resourceId: 'r-2', reason: 'no-closer' },
            { resourceId: 'r-4', reason: 'lease-expiry-pending' },
            { resourceId: 'r-5', reason: 'operation-open' },
            { resourceId: 'r-6', reason: 'within-grace' }
          ]
        }
      }
    });
    openPage();
    await screen.findByText('已授权');
    fireEvent.click(screen.getByText('最近一次清扫结果'));
    expect(screen.getByText(/r-1 · 静默待确认/)).toBeDefined();
    expect(screen.getByText(/r-2 · 无法关闭/)).toBeDefined();
    expect(screen.getByText(/r-4 · 租约即将过期/)).toBeDefined();
    expect(screen.getByText(/r-5 · 操作进行中/)).toBeDefined();
    expect(screen.getByText(/r-6 · 宽限期内/)).toBeDefined();
    expect(
      screen.queryByText(
        /quiescent-pending|no-closer|lease-expiry-pending|operation-open|within-grace/
      )
    ).toBeNull();
  });

  it('dates each live resource by creation and update in the table, as the drawer does', async () => {
    statusApi.status.mockResolvedValue(healthyStatus);
    openPage();
    const table = await screen.findByRole('table', { name: '存活资源' });
    // The resource drawer shows both 创建时间 and 更新时间; the leak-detection
    // table must not drop the creation time, which tells how long a resource
    // has outlived its task.
    expect(table.querySelector('time[datetime="2026-10-16T03:00:00Z"]')).not.toBeNull();
    expect(table.querySelector('time[datetime="2026-10-16T04:00:00Z"]')).not.toBeNull();
  });

  it('opens a live resource with its owner name and ids as copy fields', async () => {
    statusApi.status.mockResolvedValue(healthyStatus);
    openPage();
    fireEvent.click(await screen.findByRole('button', { name: /^查看浏览器资源/ }));
    const drawer = within(await screen.findByRole('dialog'));
    expect(drawer.getByRole('heading', { name: '浏览器资源' })).toBeDefined();
    expect(drawer.getByText('清理残留：process p-2')).toBeDefined();
    expect(drawer.getByText('0192f6a1-cccc-7d4e-8a2c-4d5e6f7a8393')).toBeDefined();
  });

  it('names every status reason prefix instead of leaking its raw code', async () => {
    const reasons: Array<[string, string]> = [
      ['cleanup-leftovers:process p-2', '清理残留：process p-2'],
      ['activation-refused:resource-quarantined', '激活被拒绝：资源已隔离'],
      ['provider-open-failed:provider unavailable', '打开资源失败：provider unavailable'],
      ['provider-close-failed:timeout', '关闭资源失败：timeout'],
      ['cas-lost-requested', '资源状态已被其他操作改变'],
      ['cas-lost-provisioning', '资源状态已被其他操作改变'],
      ['local_host_restarted', '本地宿主已重启']
    ];
    statusApi.status.mockResolvedValue({
      ...healthyStatus,
      resources: {
        ...healthyStatus.resources,
        live: reasons.map(([statusReason], index) => ({
          ...healthyStatus.resources.live[0]!,
          resourceId: `0192f6a1-aaaa-7d4e-8a2c-4d5e6f7a83${90 + index}`,
          statusReason
        }))
      }
    });
    openPage();
    await screen.findByText('已授权');
    for (const [, expected] of reasons) {
      expect(screen.getAllByText(expected).length).toBeGreaterThan(0);
    }
    expect(
      screen.queryByText(
        /cleanup-leftovers|activation-refused|provider-open-failed|provider-close-failed|cas-lost|local_host_restarted/
      )
    ).toBeNull();
  });

  it('shows the failure state honestly — never a fake all-normal view', async () => {
    statusApi.status.mockRejectedValue(new Error('permission denied'));
    openPage();
    await waitFor(() => expect(screen.getByText('无法加载浏览器与桌面')).toBeDefined());
    expect(screen.getByRole('alert')).toBeDefined();
    expect(screen.queryByText(/permission denied/)).toBeNull();
    // 数据面完全缺席：没有任何“正常”字样。
    expect(screen.queryByText(/存活 \d+ \/ 上限 \d+/)).toBeNull();
    statusApi.status.mockResolvedValue(healthyStatus);
    fireEvent.click(screen.getByRole('button', { name: '重试' }));
    await screen.findByText('浏览器资源');
    expect(screen.queryByText('无法加载浏览器与桌面')).toBeNull();
  });

  it('retains the last result on outage but conceals it when permission is withdrawn', async () => {
    statusApi.status.mockResolvedValueOnce(healthyStatus);
    openPage();
    await screen.findByText('浏览器资源');
    statusApi.status.mockRejectedValueOnce(new Error('offline'));
    fireEvent.click(screen.getByRole('button', { name: '刷新' }));
    await screen.findByText('刷新失败，已保留上次结果');
    expect(screen.getByText('浏览器资源')).toBeDefined();
    statusApi.status.mockRejectedValueOnce(new ApiError(403, 'forbidden'));
    fireEvent.click(screen.getByRole('button', { name: '重试' }));
    await screen.findByText('无权查看交互运行状态');
    expect(screen.queryByText('浏览器资源')).toBeNull();
    statusApi.status.mockRejectedValueOnce(new Error('offline'));
    fireEvent.click(screen.getByRole('button', { name: '重试' }));
    await screen.findByText('无法加载浏览器与桌面');
    expect(screen.queryByText('浏览器资源')).toBeNull();
  });

  it('names a requested resource in the summary instead of its raw status', async () => {
    statusApi.status.mockResolvedValue({
      ...healthyStatus,
      resources: {
        ...healthyStatus.resources,
        counts: [...healthyStatus.resources.counts, { status: 'requested', count: 1 }]
      }
    });
    openPage();
    await waitFor(() => expect(screen.getByText(/已请求 1/)).toBeDefined());
    expect(screen.queryByText(/requested 1/)).toBeNull();
  });

  it('names unknown resource, event and reason codes instead of leaking them', async () => {
    statusApi.status.mockResolvedValue({
      ...healthyStatus,
      sweep: {
        ...healthyStatus.sweep,
        lastReap: {
          ...healthyStatus.sweep.lastReap!,
          skipped: [{ resourceId: 'r-9', reason: 'future_skip_reason' }]
        }
      },
      capacity: {
        ...healthyStatus.capacity,
        countedStatuses: [...healthyStatus.capacity.countedStatuses, 'future_status']
      },
      resources: {
        counts: [...healthyStatus.resources.counts, { status: 'future_status', count: 2 }],
        live: [
          {
            ...healthyStatus.resources.live[0]!,
            kind: 'future_kind',
            status: 'future_status',
            statusReason: 'future_reason'
          }
        ]
      },
      operations: { counts: [{ state: 'future_state', count: 3 }] },
      events: [
        {
          name: 'resource.reaped',
          level: 'future_level',
          message: '已回收残留资源。',
          time: '2026-10-16T04:00:00Z'
        }
      ]
    });
    openPage();
    await screen.findByText('已授权');
    fireEvent.click(screen.getByText('最近一次清扫结果'));
    expect(screen.getByText(/r-9 · 其他跳过原因/)).toBeDefined();
    expect(screen.getByText('其他资源类型资源')).toBeDefined();
    expect(screen.getAllByText(/未知状态/).length).toBeGreaterThan(0);
    expect(screen.getByText('未知级别')).toBeDefined();
    expect(screen.queryByText(/future_/)).toBeNull();
  });

  it('renders the honest not-yet-swept zero state', async () => {
    statusApi.status.mockResolvedValue({
      ...healthyStatus,
      sweep: {
        ...healthyStatus.sweep,
        lastScan: null,
        lastScanAt: null,
        lastReap: null,
        lastReapAt: null
      }
    });
    openPage();
    await waitFor(() => expect(screen.getByText(/本进程尚未清扫/)).toBeDefined());
  });
});
