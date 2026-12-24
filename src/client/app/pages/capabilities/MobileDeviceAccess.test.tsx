import { mobileAccessRecord } from '@keeco/contracts/mobile-device';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import { performMobileDeviceAction } from '@keeco/shared/api/mobileDevice';
import { formatFullDateTime } from '@keeco/shared/format';
import { MobileDeviceAccess, RecentAccess } from './MobileDeviceAccess';

vi.mock('@keeco/shared/auth', () => ({
  useAuth: () => ({ user: { kind: 'local-owner', ownerId: 'owner' } })
}));
vi.mock('@keeco/shared/api/mobileDevice', async (original) => ({
  ...(await original<typeof import('@keeco/shared/api/mobileDevice')>()),
  describeMobileDevice: async () => ({ actions: ['accesses.read', 'share.text'], shared: false }),
  performMobileDeviceAction: vi.fn()
}));
afterEach(cleanup);

it('shows launcher receipt destinations and separates requests from OS-confirmed additions', async () => {
  const id = (n: number) => '01900000-0000-7000-8000-0000000000' + String(n).padStart(2, '0');
  const cases = [
    ['systemSearch.set', 'completed', { enabled: true }],
    ['systemSearch.set', 'completed', { enabled: false }],
    ['shortcut.pin', 'opened', { destination: 'photos' }],
    ['shortcut.pin', 'opened', { destination: 'home' }],
    ['widget.pin', 'opened', {}],
    ['tile.add', 'completed', { destination: 'file' }],
    ['tile.add', 'cancelled', { destination: 'photo' }]
  ] as const;
  const records = cases.map(([action, status, scope], index) => {
    const platform = action === 'systemSearch.set' ? 'ios' : 'android';
    return {
      ref: id(index),
      at: '2026-12-19T08:20:00Z',
      action,
      count: 0,
      scope: { ...scope, name: 'private-file', path: '/private/path' },
      receipt: {
        requestId: id(10 + index),
        deviceId: id(20),
        platform,
        status,
        source:
          index === 2
            ? { kind: 'run', runId: id(8), callId: 'launcher-1', approvedInKeeCo: false }
            : { kind: 'manual' },
        component: {
          packageKey: '@keeco/plugins/' + platform + '-launcher',
          packageDigest: 'sha256:' + 'a'.repeat(64),
          packageId: id(21),
          resourceId: id(22),
          installationId: id(23),
          controlVersion: 1,
          componentId: 'host'
        }
      }
    };
  });
  vi.mocked(performMobileDeviceAction).mockResolvedValue({
    status: 'completed',
    records: mobileAccessRecord.array().parse(records)
  });
  const { container } = render(
    <QueryClientProvider client={new QueryClient()}>
      <RecentAccess actions={['systemSearch.set', 'shortcut.pin', 'widget.pin', 'tile.add']} />
    </QueryClientProvider>
  );
  await screen.findByText('已确认添加');
  expect(screen.getAllByText('系统已接受请求')).toHaveLength(2);
  expect(screen.getAllByText('已交给系统处理')).toHaveLength(3);
  expect(screen.getByText('已取消')).toBeTruthy();
  const review = screen.getByText(/Android.*任务.*查看详情/);
  fireEvent.click(review);
  expect(review.closest('details')?.textContent).toContain('选照片');
  expect(review.closest('details')?.textContent).toContain('launcher-1');
  for (const label of ['添加 7 个公开入口', '移除搜索入口', '打开 KeeCo', '拍照', '选文件'])
    expect(screen.getByText(label)).toBeTruthy();
  expect(container.textContent).not.toMatch(/private-file|private\/path|已固定|已发布|0 条/u);
});

it('shows the health access window, source scope and failures without exposing readings or source names', async () => {
  const id = (n: number) => '01900000-0000-7000-8000-0000000000' + String(n).padStart(2, '0');
  const startAt = '2026-12-18T02:20:00Z';
  const endAt = '2026-12-18T05:45:00Z';
  const records = (
    [
      [
        'health.summary',
        'ios',
        {
          kind: 'heartRate',
          includeSources: true,
          sourcesTruncated: true,
          sourceCount: 1,
          hasReading: true
        }
      ],
      ['health.steps', 'android', { hasReading: false }],
      ['health.summary', 'android', { kind: 'sleep' }]
    ] as const
  ).map(([action, platform, scope], index) => ({
    ref: id(index),
    action,
    at: endAt,
    count: 0,
    scope: { startAt, endAt, ...scope, value: 4267.5, sources: ['private-source'] },
    receipt: {
      requestId: id(10 + index),
      deviceId: id(20),
      platform,
      ...(index === 2
        ? { status: 'failed', failureCode: 'health_too_many_records' }
        : { status: 'completed' }),
      source:
        index === 0
          ? { kind: 'run', runId: id(8), callId: 'health-1', approvedInKeeCo: false }
          : { kind: 'manual' },
      component: {
        packageKey: '@keeco/plugins/' + platform + '-health',
        packageDigest: 'sha256:' + 'a'.repeat(64),
        packageId: id(21),
        resourceId: id(22),
        installationId: id(23),
        controlVersion: 1,
        componentId: 'host'
      }
    }
  }));
  vi.mocked(performMobileDeviceAction).mockResolvedValue({
    status: 'completed',
    records: mobileAccessRecord.array().parse(records)
  });
  const { container } = render(
    <QueryClientProvider client={new QueryClient()}>
      <RecentAccess actions={['health.summary', 'health.steps']} />
    </QueryClientProvider>
  );
  await screen.findByText('已读取汇总');
  fireEvent.click(screen.getByText(/iOS.*任务.*查看详情/));
  for (const label of [
    '平均心率',
    '步数合计',
    '睡眠时长',
    '本次请求包含来源',
    '系统未提供完整来源。',
    '没有可见数据',
    'health-1'
  ])
    expect(screen.getByText(label)).toBeTruthy();
  expect(
    screen.getAllByText(formatFullDateTime(startAt) + ' – ' + formatFullDateTime(endAt))
  ).toHaveLength(3);
  expect(screen.getAllByText('不包含')).toHaveLength(2);
  expect(screen.getByText('健康记录过多，请缩短查询时段。')).toBeTruthy();
  expect(screen.queryByText(/health_too_many_records/)).toBeNull();
  expect(container.textContent).not.toMatch(/4267|private-source|0 条|0 步|已授权/u);
});

it('keeps job submissions, requests and confirmed cancellations distinct in recent access', async () => {
  const id = (n: number) => '01900000-0000-7000-8000-0000000000' + String(n).padStart(2, '0');
  const cases = [
    ['print.pdf', 'attachment', 'queued'],
    ['print.jobs', 'own-print-jobs', 'started'],
    ['print.cancel', 'own-print-job', 'cancel_requested'],
    ['downloads.start', 'public-download', 'running'],
    ['downloads.list', 'own-downloads', undefined],
    ['downloads.cancel', 'own-download', 'cancelled'],
    ['print.pdf', 'attachment', undefined],
    ['print.cancel', 'own-print-job', undefined]
  ] as const;
  const records = cases.map(([action, resource, jobState], index) => ({
    ref: id(index),
    action,
    at: '2026-12-18T05:45:00Z',
    count: action === 'downloads.list' ? 50 : 1,
    ...(action === 'downloads.list' ? { truncated: true } : {}),
    scope: { resource },
    receipt: {
      requestId: id(index + 10),
      deviceId: id(20),
      status: index === 7 ? 'cancelled' : 'completed',
      platform: index === 6 ? 'ios' : 'android',
      jobState,
      ...(index <= 2 ? { jobRef: id(10) } : {}),
      component: {
        packageKey:
          '@keeco/plugins/' +
          (index === 6
            ? 'ios-print'
            : action.startsWith('print.')
              ? 'android-print'
              : 'android-downloads'),
        packageDigest: 'sha256:' + 'a'.repeat(64),
        packageId: id(21),
        resourceId: id(22),
        installationId: id(23),
        controlVersion: 1,
        componentId: 'host'
      },
      source: { kind: 'manual' }
    }
  }));
  vi.mocked(performMobileDeviceAction).mockResolvedValue({
    status: 'completed',
    records: mobileAccessRecord.array().parse(records)
  });
  render(
    <QueryClientProvider client={new QueryClient()}>
      <RecentAccess actions={cases.map(([action]) => action)} />
    </QueryClientProvider>
  );
  expect(await screen.findByText('已提交打印任务 · 已排队')).toBeTruthy();
  for (const label of [
    '正在打印',
    '已申请取消，等待确认',
    '已提交下载任务 · 正在下载',
    '已完成 · 50 条，还有更多',
    '下载任务已取消',
    '已提交打印任务',
    '未提交取消请求'
  ])
    expect(screen.getByText(label)).toBeTruthy();
  expect(screen.getAllByText('关联任务编号')).toHaveLength(2);
  expect(screen.getByText('操作 ID（任务编号）')).toBeTruthy();
  expect(screen.getAllByText(id(10))).toHaveLength(3);
  expect(screen.queryByText(/1 条/)).toBeNull();
});

it('names an unknown device action in Chinese instead of leaking the raw code', async () => {
  const id = (n: number) => '01900000-0000-7000-8000-0000000000' + String(n).padStart(2, '0');
  vi.mocked(performMobileDeviceAction).mockResolvedValue({
    status: 'completed',
    records: mobileAccessRecord.array().parse([
      {
        ref: id(1),
        action: 'future.action',
        at: '2026-12-18T05:45:00Z',
        count: 1,
        scope: {},
        receipt: {
          requestId: id(2),
          deviceId: id(3),
          status: 'completed',
          platform: 'android',
          component: {
            packageKey: '@keeco/plugins/android-future',
            packageDigest: 'sha256:' + 'a'.repeat(64),
            packageId: id(4),
            resourceId: id(5),
            installationId: id(6),
            controlVersion: 1,
            componentId: 'host'
          },
          source: { kind: 'manual' }
        }
      }
    ])
  });
  render(
    <QueryClientProvider client={new QueryClient()}>
      <RecentAccess actions={['future.action' as never]} />
    </QueryClientProvider>
  );
  expect(await screen.findByText('其他设备操作')).toBeTruthy();
  expect(screen.queryByText(/future\.action/)).toBeNull();
});

it('exposes a handoff receipt even when the plugin needs no system permission switch', async () => {
  const packageKey = '@keeco/plugins/android-share';
  const digest = 'sha256:' + 'b'.repeat(64);
  const id = (n: number) => '01900000-0000-7000-8000-00000000000' + n;
  vi.mocked(performMobileDeviceAction).mockResolvedValue({
    status: 'completed',
    records: [
      {
        ref: id(1),
        action: 'share.text',
        at: '2026-12-18T05:45:00Z',
        count: 0,
        scope: { resource: 'shared-text' },
        receipt: {
          requestId: id(2),
          deviceId: id(3),
          status: 'opened',
          platform: 'android',
          component: {
            packageKey,
            packageDigest: digest,
            packageId: id(4),
            resourceId: id(5),
            installationId: id(6),
            controlVersion: 1,
            componentId: 'host'
          },
          source: { kind: 'run', runId: id(7), callId: 'share-1', approvedInKeeCo: true }
        }
      }
    ]
  });
  render(
    <QueryClientProvider client={new QueryClient()}>
      <MobileDeviceAccess
        pkg={{
          packageKey,
          packageId: id(4),
          digest,
          originalVersion: '1.0.0',
          components: [],
          declaredCapabilities: [
            {
              id: 'share.text',
              kind: 'tool',
              title: '分享文字',
              description: '分享文字',
              version: '1.0.0',
              input: {},
              output: {},
              effect: 'external-unknown',
              permissions: [{ resourceType: 'device', action: 'share.text' }]
            }
          ]
        }}
      />
    </QueryClientProvider>
  );
  expect(await screen.findByText('已打开系统界面')).toBeTruthy();
  expect(screen.queryByText('已完成')).toBeNull();
  const summary = screen.getByText(/Android.*查看详情/);
  fireEvent.click(summary);
  expect(summary.closest('details')?.open).toBe(true);
  for (const value of [packageKey, id(3), id(6), id(7), 'share-1', '本次分享的文字'])
    expect(screen.getByText(value)).toBeTruthy();
});

it('shows page counts for completed native reads without misreporting count-only or failed queries', async () => {
  const id = (n: number) => '01900000-0000-7000-8000-0000000000' + String(n).padStart(2, '0');
  const actions = [
    'calendar.read',
    'contacts.read',
    'photos.read',
    'albums.read',
    'media.pick',
    'share.receive',
    'file.share',
    'files.export'
  ] as const;
  const records = actions.map((action, index) => ({
    ref: id(index + 1),
    action,
    at: '2026-12-18T05:45:00Z',
    count: index + 1,
    scope:
      action === 'files.export'
        ? { resource: 'attachment', total: 8 }
        : action === 'file.share'
          ? { resource: 'attachment' }
          : action === 'media.pick'
            ? { resource: 'selected-file' }
            : action === 'share.receive'
              ? { resource: 'incoming-share' }
              : index === 2
                ? { countOnly: true }
                : {},
    receipt: {
      requestId: id(index + 10),
      deviceId: id(20),
      status:
        action === 'file.share'
          ? 'opened'
          : index === 3 || action === 'share.receive'
            ? 'failed'
            : 'completed',
      ...(action === 'share.receive' ? { failureCode: 'share_failed' } : {}),
      platform: 'ios',
      component: {
        packageKey:
          action === 'files.export'
            ? '@keeco/plugins/ios-files'
            : action === 'share.receive' || action === 'file.share'
              ? '@keeco/plugins/ios-share'
              : action === 'media.pick'
                ? '@keeco/plugins/photos'
                : '@keeco/plugins/calendar',
        packageDigest: 'sha256:' + 'b'.repeat(64),
        packageId: id(21),
        resourceId: id(22),
        installationId: id(23),
        controlVersion: 1,
        componentId: 'host'
      },
      source: { kind: 'manual' }
    }
  }));
  vi.mocked(performMobileDeviceAction).mockResolvedValue({
    status: 'completed',
    records: mobileAccessRecord.array().parse(records)
  });
  render(
    <QueryClientProvider client={new QueryClient()}>
      <RecentAccess actions={[...actions]} />
    </QueryClientProvider>
  );
  expect(await screen.findByText(/已完成.*1 条/)).toBeTruthy();
  expect(screen.getByText(/已完成.*2 条/)).toBeTruthy();
  expect(screen.queryByText(/[34] 条/)).toBeNull();
  expect(screen.getByText(/已完成.*5 个文件/)).toBeTruthy();
  expect(screen.getByText('在系统选择器中选取的内容')).toBeTruthy();
  expect(
    screen.getByText('无法接收分享，请重新分享。每次最多 8 个文件，合计不超过 16 MiB。')
  ).toBeTruthy();
  expect(screen.queryByText(/share_failed/)).toBeNull();
  expect(screen.queryByText(/6 个文件/)).toBeNull();
  expect(screen.getByText(/已打开系统界面.*7 个文件/)).toBeTruthy();
  expect(screen.getAllByText('指定的附件')).toHaveLength(2);
  expect(screen.getByText('已导出 8 个附件')).toBeTruthy();
});

it('shows the installer outcome, cellular handoff and record counts without including phone numbers', async () => {
  const id = (n: number) => '01900000-0000-7000-8000-0000000000' + String(n).padStart(2, '0');
  const actions = [
    'installer.install',
    'installer.jobs',
    'installer.settings',
    'dialer.call',
    'dialer.history',
    'phoneApp.open',
    'messageApp.open',
    'carrier.open'
  ] as const;
  const records = actions.map((action, index) => {
    const host = action.startsWith('installer.')
      ? 'android-package-installer'
      : action === 'phoneApp.open'
        ? 'android-phone'
        : action === 'messageApp.open'
          ? 'android-messaging'
          : action === 'carrier.open'
            ? 'ios-carrier-messaging'
            : 'ios-dialer';
    const android = host.startsWith('android-');
    return {
      ref: id(index),
      action,
      at: '2026-12-19T10:14:00Z',
      count: index + 1,
      scope: {},
      receipt: {
        platform: android ? 'android' : 'ios',
        requestId: id(10 + index),
        deviceId: id(20),
        status:
          action === 'dialer.call' || action.endsWith('.open') || action === 'installer.settings'
            ? 'opened'
            : 'completed',
        ...(action === 'installer.install'
          ? { jobRef: id(10 + index), jobState: 'completed' }
          : {}),
        source: { kind: 'manual' },
        component: {
          packageKey: '@keeco/plugins/' + host,
          packageDigest: 'sha256:' + 'c'.repeat(64),
          packageId: id(21),
          resourceId: id(22),
          installationId: id(23),
          controlVersion: 1,
          componentId: 'host'
        }
      }
    };
  });
  vi.mocked(performMobileDeviceAction).mockResolvedValue({
    status: 'completed',
    records: mobileAccessRecord.array().parse(records)
  });
  render(
    <QueryClientProvider client={new QueryClient()}>
      <RecentAccess actions={[...actions]} />
    </QueryClientProvider>
  );
  expect(await screen.findByText('已安装')).toBeTruthy();
  for (const label of ['已交给系统拨号', '已打开系统设置', '已完成 · 2 条', '已完成 · 5 条'])
    expect(screen.getByText(label)).toBeTruthy();
  expect(screen.getByText('已打开拨号盘')).toBeTruthy();
  expect(screen.getAllByText('已打开收件箱')).toHaveLength(2);
  expect(screen.queryByText('已接通')).toBeNull();
  expect(screen.queryByText('已发送')).toBeNull();
});
it('reports playback and NFC readback in history without trusting unverified data', async () => {
  const id = (n: number) => '01900000-0000-7000-8000-0000000000' + String(n).padStart(2, '0');
  const entries = [
    ['music.control', { command: 'pause', playback: { outcome: 'confirmed', state: 'paused' } }],
    ['media.control', { command: 'next', playback: { outcome: 'submitted', state: 'playing' } }],
    ['music.control', { command: 'queue', playback: { outcome: 'confirmed', state: 'playing' } }],
    ['nfcTag.write', { tagWrite: { kind: 'url', bytes: 24, replaced: false, verified: true } }],
    [
      'nfcTag.write',
      { tagWrite: { kind: 'text', bytes: 24, replaced: true, verified: true, text: 'private' } }
    ]
  ] as const;
  const records = entries.map(([action, scope], i) => ({
    ref: id(i),
    action,
    scope,
    at: '2026-12-18T05:45:00Z',
    count: 1,
    receipt: {
      requestId: id(10 + i),
      deviceId: id(20),
      status: 'completed',
      platform: action === 'music.control' ? 'ios' : 'android',
      component: {
        packageKey:
          '@keeco/plugins/' +
          (action === 'music.control'
            ? 'music'
            : action === 'media.control'
              ? 'android-media'
              : 'android-nfc'),
        packageDigest: 'sha256:' + 'a'.repeat(64),
        packageId: id(21),
        resourceId: id(22),
        installationId: id(23),
        controlVersion: 1,
        componentId: 'host'
      },
      source: { kind: 'manual' }
    }
  }));
  vi.mocked(performMobileDeviceAction).mockResolvedValue({
    status: 'completed',
    records: mobileAccessRecord.array().parse(records)
  });
  render(
    <QueryClientProvider client={new QueryClient()}>
      <RecentAccess actions={entries.map(([action]) => action)} />
    </QueryClientProvider>
  );
  await screen.findByText('已核实暂停播放');
  expect(screen.getAllByText('已提交播放控制请求，未核实结果')).toHaveLength(2);
  expect(screen.queryByText('已核实正在播放')).toBeNull();
  expect(screen.getByText('已写入链接并回读核实。')).toBeTruthy();
  expect(screen.getByText('已回读核实')).toBeTruthy();
  expect(screen.getByText('无法核实写入结果')).toBeTruthy();
  expect(screen.queryByText(/private/)).toBeNull();
});

it.each([
  ['ios-calendar', 'event.create', '@keeco/bundle-calendar', 'ios'],
  ['android-calendar', 'event.create', '@keeco/plugins/calendar', 'android'],
  ['android-sms', 'sms.compose', '@keeco/sms', 'android'],
  ['ios-sms', 'sms.compose', '@keeco/plugins/sms', 'ios'],
  ['ios-contacts', 'contact.create', '@keeco/bundle-contacts', 'ios'],
  ['android-photos', 'photo.save', '@keeco/plugins/photos', 'android'],
  ['android-dial', 'phone.dial', '@keeco/device-actions', 'android'],
  ['ios-scheduled-notifications', 'notification.schedule', '@keeco/plugins/alarms', 'ios']
] as const)(
  'shows the original %s predecessor binding on this platform only',
  async (host, action, original, platform) => {
    const id = (n: number) => '01900000-0000-7000-8000-0000000000' + String(n).padStart(2, '0');
    const records = [platform, platform === 'android' ? 'ios' : 'android', platform].map(
      (os, i) => ({
        ref: id(i + 1),
        action,
        at: '2026-12-18T05:45:00Z',
        count: 0,
        scope: action === 'event.create' ? { chooseOnDevice: true } : {},
        receipt: {
          requestId: id(i + 10),
          deviceId: id(20),
          status: action === 'sms.compose' ? 'opened' : 'completed',
          platform: os,
          source: { kind: 'manual' },
          component: {
            packageKey: i === 2 ? '@keeco/plugins/unrelated' : original,
            packageDigest: 'sha256:' + 'b'.repeat(64),
            packageId: id(21),
            resourceId: id(22),
            installationId: id(30 + i),
            controlVersion: 1,
            componentId: 'host'
          }
        }
      })
    );
    vi.mocked(performMobileDeviceAction).mockResolvedValue({
      status: 'completed',
      records: mobileAccessRecord.array().parse(records)
    });
    render(
      <QueryClientProvider client={new QueryClient()}>
        <RecentAccess actions={[action]} packageKey={'@keeco/plugins/' + host} />
      </QueryClientProvider>
    );
    expect(await screen.findByText(original)).toBeTruthy();
    expect(screen.getByText(id(30))).toBeTruthy();
    expect(screen.queryByText(id(31))).toBeNull();
    expect(screen.queryByText(id(32))).toBeNull();
    if (host === 'android-calendar') expect(screen.getByText('在手机上选择日历')).toBeTruthy();
  }
);

it('attributes partial photo selection to the system permission plugin without mixing in contacts', async () => {
  const id = (n: number) => '01900000-0000-7000-8000-0000000000' + String(n).padStart(2, '0');
  const controls = '@keeco/plugins/ios-device-actions';
  const records = ['photos', 'contacts', 'photos', 'photos', 'contacts'].map((permission, i) =>
    mobileAccessRecord.parse({
      ref: id(i + 1),
      action: i >= 3 ? 'access.minimum' : 'access.select',
      scope:
        i >= 3
          ? { permission, requestedLevel: 'add', state: 'limited', limitedTo: 'add' }
          : { permission },
      count: 0,
      at: '2026-12-18T05:45:00Z',
      receipt: {
        requestId: id(10 + i),
        deviceId: id(21),
        status: i >= 3 ? 'completed' : i === 2 ? 'failed' : 'opened',
        ...(i === 2 ? { failureCode: 'picker_unavailable' } : {}),
        platform: 'ios',
        source: { kind: 'manual' },
        component: {
          packageKey: controls,
          packageDigest: 'sha256:' + 'b'.repeat(64),
          packageId: id(22),
          resourceId: id(23),
          installationId: id(24),
          controlVersion: 1,
          componentId: 'host'
        }
      }
    })
  );
  vi.mocked(performMobileDeviceAction).mockImplementation(async (_, input) => ({
    status: 'completed',
    records: records.filter(({ action }) => (input.actions as string[]).includes(action))
  }));
  render(
    <QueryClientProvider client={new QueryClient()}>
      <RecentAccess
        actions={['photos.read']}
        packageKey="@keeco/plugins/ios-photos"
        permissions={['photos']}
      />
    </QueryClientProvider>
  );
  await screen.findByText('已打开系统界面');
  expect(screen.getAllByText('调整部分授权')).toHaveLength(2);
  expect(screen.getByText('已完成')).toBeTruthy();
  expect(screen.getByText('按需申请系统授权')).toBeTruthy();
  expect(screen.getByText('申请范围')).toBeTruthy();
  expect(screen.getByText('仅添加')).toBeTruthy();
  expect(screen.getByText('实际授权')).toBeTruthy();
  expect(screen.getByText('仅可添加，无法读取')).toBeTruthy();
  expect(screen.queryByText(id(11))).toBeNull();
  expect(screen.queryByText(id(14))).toBeNull();
  expect(screen.getAllByText(controls)).toHaveLength(3);
  expect(screen.getByText(/无法打开系统选择器/)).toBeTruthy();
});

it('shows only the current permission change for a calendar and preserves its original host binding', async () => {
  const id = (n: number) => '01900000-0000-7000-8000-0000000000' + String(n).padStart(2, '0');
  const controls = '@keeco/plugins/ios-device-actions';
  const records = ['calendar', 'notifications', 'recipients', 'calendar'].map((domain, index) =>
    mobileAccessRecord.parse({
      ref: id(index + 1),
      action: 'scope.write',
      scope: {
        domain,
        selectedCount: 1,
        previous: { domain, selectedCount: 'all' },
        calendars: ['do-not-display']
      },
      count: 0,
      at: '2026-12-18T05:45:00Z',
      receipt: {
        requestId: id(index + 10),
        deviceId: id(21),
        status: 'completed',
        platform: 'ios',
        source: { kind: 'manual' },
        component: {
          packageKey: index === 3 ? '@keeco/plugins/other' : controls,
          packageDigest: 'sha256:' + 'b'.repeat(64),
          packageId: id(22),
          resourceId: id(23),
          installationId: id(24),
          controlVersion: 1,
          componentId: 'host'
        }
      }
    })
  );
  vi.mocked(performMobileDeviceAction).mockImplementation(async (_, input) => ({
    status: 'completed',
    records: (input.actions as string[]).includes('scope.write') ? records : []
  }));
  render(
    <QueryClientProvider client={new QueryClient()}>
      <RecentAccess
        actions={['calendar.read']}
        packageKey="@keeco/plugins/ios-calendar"
        domains={['calendar']}
      />
    </QueryClientProvider>
  );
  expect(await screen.findByText('日历读取范围')).toBeTruthy();
  for (const text of ['已更新', '变更前', '变更后', '全部日历', '已选 1 个日历', controls, id(10)])
    expect(screen.getByText(text)).toBeTruthy();
  for (const text of ['do-not-display', id(11), id(12), id(13)])
    expect(screen.queryByText(text)).toBeNull();
});
