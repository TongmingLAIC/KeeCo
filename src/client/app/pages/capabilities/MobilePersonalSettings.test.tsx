import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { MemoryRouter } from 'react-router-dom';
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { beforeEach, afterEach, expect, it, vi } from 'vitest';
import { describeMobileDevice, performMobileDeviceAction } from '@keeco/shared/api/mobileDevice';
import { withPluginDeactivation } from '@keeco/shared/pluginUI/deactivation';
import type { MobileDeviceAction, MobileDeviceResult } from '@keeco/contracts/mobile-device';
import type { CatalogInstall } from '../capabilityInventory';
import type { PluginPackage } from '../pluginLibraryPresentation';
import { systemUI } from '@keeco/plugins/composition/system-ui';
import { createApplicationUI } from '../../plugins/runtime';
import { UISurfaceProvider } from '@keeco/shared/pluginUI/index';
import { MobileDeviceAccess } from './MobileDeviceAccess';

const user = vi.hoisted(() => ({
  kind: 'local-owner',
  ownerId: 'owner',
  id: 'subject',
  tenantId: 'tenant'
}));
vi.mock('@keeco/shared/auth', () => ({ useAuth: () => ({ user }) }));
vi.mock('@keeco/shared/api/mobileDevice', async (original) => ({
  ...(await original<typeof import('@keeco/shared/api/mobileDevice')>()),
  describeMobileDevice: vi.fn(),
  performMobileDeviceAction: vi.fn()
}));
const capabilities = vi.mocked(describeMobileDevice);
const run = vi.mocked(performMobileDeviceAction);
const target = { ownerId: 'owner', installationId: '01900000-0000-7000-8000-000000000009' };
const assistant = [
  'assistant.status',
  'assistant.request',
  'assistant.settings',
  'assistant.take'
] satisfies MobileDeviceAction[];
const reminder = [
  'screenTime.status',
  'screenTime.configure',
  'screenTime.stop'
] satisfies MobileDeviceAction[];
const inactive = {
  authorization: 'notDetermined',
  notification: 'notDetermined',
  monitoring: false
} as const;
const active = {
  authorization: 'approved',
  notification: 'denied',
  monitoring: true,
  minutes: 65,
  selection: { apps: 2, categories: 4, domains: 1 },
  thresholdReached: false
} as const;
const completed = (data: MobileDeviceResult['data']): MobileDeviceResult => ({
  status: 'completed',
  data
});

beforeEach(() => {
  vi.stubGlobal('__keecoNativeBridge', { request: vi.fn() });
  user.kind = 'local-owner';
  user.ownerId = 'owner';
});
const runtimes = new Set<ReturnType<typeof createApplicationUI>>();
afterEach(async () => {
  cleanup();
  for (const runtime of runtimes) await runtime.dispose();
  runtimes.clear();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  vi.resetAllMocks();
});

async function choose(name: string, label: string) {
  fireEvent.mouseDown(screen.getByRole('combobox', { name }));
  fireEvent.click(await screen.findByRole('option', { name: label }));
}

function mount(
  android: boolean,
  available?: MobileDeviceAction[],
  approved = true,
  extra?: { host: string; actions: MobileDeviceAction[]; staleTime?: number }
) {
  vi.spyOn(navigator, 'userAgent', 'get').mockReturnValue(android ? 'Android' : 'iPhone');
  const hostKey = extra?.host ?? (android ? 'android-assistant' : 'ios-screen-time');
  const actions = extra?.actions ?? (android ? assistant : reminder);
  capabilities.mockResolvedValue({ actions: available ?? actions, shared: false });
  const pkg = {
    hostKey,
    packageKey: '@keeco/plugins/' + hostKey,
    packageId: '01900000-0000-7000-8000-000000000008',
    digest: 'sha256:' + 'a'.repeat(64),
    originalVersion: systemUI[hostKey]?.version ?? '1.0.0',
    components: [{ id: 'host', kind: 'bundle-host', name: hostKey }],
    declaredCapabilities: actions.map((action) => ({
      permissions: [{ resourceType: 'device', action }]
    }))
  } as unknown as PluginPackage;
  const row: CatalogInstall = {
    revision: pkg,
    control: { phase: 'idle' },
    codeApproved: approved,
    installation: {
      id: target.installationId,
      scopeKind: 'user',
      scopeId: user.id,
      tenantId: user.tenantId,
      observedState: 'active',
      desiredState: 'enabled',
      controlVersion: 1
    }
  };
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false, staleTime: extra?.staleTime ?? 0 } }
  });
  const runtime = createApplicationUI({
    bindings: [
      {
        pluginKey: 'keeco.' + hostKey,
        version: pkg.originalVersion!,
        active: true,
        generation: 'test-1'
      }
    ]
  });
  runtimes.add(runtime);
  const page = () => (
    <QueryClientProvider client={client}>
      <MemoryRouter>
        <UISurfaceProvider value={runtime.registry}>
          <MobileDeviceAccess pkg={pkg} row={row} />
        </UISurfaceProvider>
      </MemoryRouter>
    </QueryClientProvider>
  );
  const view = render(page());
  return { row, refresh: () => view.rerender(page()), client, runtime };
}

it('pins status and role changes, warns before the system picker, and checks the role on return', async () => {
  run
    .mockResolvedValueOnce(completed({ held: false }))
    .mockResolvedValueOnce(completed({ held: true }))
    .mockResolvedValueOnce({ status: 'opened' })
    .mockResolvedValueOnce(completed({ held: false }));
  mount(true);
  const enable = await screen.findByRole('button', { name: '设为默认助理' });
  expect(
    screen.getByText('Android 可能同时授予 KeeCo 读取短信和通话记录的权限。助手不会读取这些数据。')
  ).toBeTruthy();
  expect(screen.getByText('在系统设置中选择 KeeCo，返回后自动核对。')).toBeTruthy();
  expect(screen.getByText('担任默认助理期间，后台接收新短信和未接来电将暂停。')).toBeTruthy();
  expect(screen.queryByText(/停用插件不会更改默认助理/)).toBeNull();
  expect(screen.queryByText('打开系统设置')).toBeNull();
  expect(run).toHaveBeenCalledExactlyOnceWith(
    'assistant.status',
    {},
    expect.any(AbortSignal),
    target
  );
  fireEvent.click(enable);
  expect(await screen.findByText('已设为 KeeCo')).toBeTruthy();
  expect(screen.getByText(/停用插件不会更改默认助理/)).toBeTruthy();
  expect(run).toHaveBeenLastCalledWith('assistant.request', {}, expect.any(AbortSignal), target);
  expect(screen.queryByText('设为默认助理')).toBeNull();
  fireEvent.click(screen.getByRole('button', { name: '打开系统设置' }));
  await screen.findByText(/已打开系统设置/);
  expect(run).toHaveBeenLastCalledWith('assistant.settings', {}, expect.any(AbortSignal), target);
  expect(screen.queryByText('已设为 KeeCo')).toBeNull();
  window.dispatchEvent(new Event('focus'));
  document.dispatchEvent(new Event('visibilitychange'));
  expect(await screen.findByText('未设为 KeeCo')).toBeTruthy();
  expect(run).toHaveBeenCalledTimes(4);
});

it('rechecks a cancelled request without claiming the role and recovers from an invalid reply', async () => {
  run
    .mockResolvedValueOnce(completed({ held: false }))
    .mockResolvedValueOnce({ status: 'cancelled' })
    .mockResolvedValueOnce(completed({ held: false }))
    .mockResolvedValueOnce(completed(inactive))
    .mockResolvedValueOnce(completed({ held: true }));
  mount(true);
  fireEvent.click(await screen.findByText('设为默认助理'));
  await waitFor(() => expect(run).toHaveBeenCalledTimes(3));
  expect(screen.queryByText('已设为 KeeCo')).toBeNull();
  fireEvent.click(screen.getByText('刷新状态'));
  await screen.findByText('暂时无法核实系统状态');
  fireEvent.click(screen.getByText('重试'));
  expect(await screen.findByText('已设为 KeeCo')).toBeTruthy();
});

it('allows initial permission requests, validates whole minutes, and distinguishes notifications from monitoring', async () => {
  run
    .mockResolvedValueOnce(completed(inactive))
    .mockResolvedValueOnce(completed(active))
    .mockResolvedValueOnce(
      completed({ ...active, notification: 'provisional', thresholdReached: true })
    )
    .mockResolvedValueOnce(completed({ ...inactive, authorization: 'approved' }));
  mount(false);
  const input = await screen.findByLabelText('每日提醒时间（分钟）');
  const enable = screen.getByRole('button', { name: '选择并启用' }) as HTMLButtonElement;
  expect(screen.queryByText('停用提醒')).toBeNull();
  for (const value of ['', '0', '1.5', '1440', '1e2', '-1']) {
    fireEvent.change(input, { target: { value } });
    expect(enable.disabled).toBe(true);
    expect(input.getAttribute('aria-describedby')).toBe(screen.getByRole('alert').id);
  }
  expect(run).toHaveBeenCalledOnce();
  fireEvent.change(input, { target: { value: '65' } });
  expect(input.getAttribute('aria-describedby')).toBeNull();
  fireEvent.click(enable);
  await screen.findByText('每天 65 分钟');
  expect(run).toHaveBeenLastCalledWith(
    'screenTime.configure',
    { minutes: 65 },
    expect.any(AbortSignal),
    target
  );
  expect(screen.getByText('2 个应用、4 个类别、1 个网站')).toBeTruthy();
  expect(screen.getByText('未允许通知，达到时长后无法提醒。')).toBeTruthy();
  expect(screen.getByText('尚未达到提醒时间')).toBeTruthy();
  fireEvent.click(screen.getByText('更换选择或时间'));
  await screen.findByText('已达到提醒时间');
  expect(screen.getByText('静默通知')).toBeTruthy();
  fireEvent.click(screen.getByText('停用提醒'));
  await screen.findByText('未启用');
  expect(run).toHaveBeenLastCalledWith('screenTime.stop', {}, expect.any(AbortSignal), target);
  expect(screen.queryByText('今日进度')).toBeNull();
});

it('keeps the owner’s stop action when an earlier reminder cannot be verified and does not replay a failed change', async () => {
  run
    .mockResolvedValueOnce(completed({ ...inactive, canStop: true }))
    .mockRejectedValueOnce(
      new Error('sensitive diagnostic', { cause: 'screen_time_session_expired' })
    )
    .mockResolvedValueOnce(completed(inactive));
  mount(false);
  await screen.findByText('待核实');
  expect(screen.getByText('系统权限待核实')).toBeTruthy();
  expect(screen.queryByText('未启用')).toBeNull();
  fireEvent.click(screen.getByText('停用提醒'));
  await screen.findByText('提醒授权已失效，请核对当前账户和插件状态。');
  expect(screen.queryByText(/sensitive/)).toBeNull();
  fireEvent.click(screen.getByText('重试'));
  await screen.findByText('未启用');
  expect(run.mock.calls.map(([action]) => action)).toEqual([
    'screenTime.status',
    'screenTime.stop',
    'screenTime.status'
  ]);
});

it('does not infer native availability or install an unapproved plugin', async () => {
  const { row, refresh } = mount(false, [], false);
  expect(screen.queryByText('每日使用提醒')).toBeNull();
  row.codeApproved = true;
  refresh();
  await screen.findByText('此设备当前无法使用这项功能。');
  expect(run).not.toHaveBeenCalled();
  capabilities.mockResolvedValue({ actions: reminder, shared: false });
  run.mockResolvedValue(completed(inactive));
  fireEvent.click(screen.getByText('重试'));
  await screen.findByText('未启用');
});

it.each(['owner', 'installation', 'deactivation'] as const)(
  'discards delayed role results after %s changes',
  async (kind) => {
    let release!: (result: MobileDeviceResult) => void;
    run
      .mockImplementationOnce(
        () =>
          new Promise((resolve) => {
            release = resolve;
          })
      )
      .mockResolvedValue(completed({ held: false }));
    const { row, refresh } = mount(true);
    await waitFor(() => expect(run).toHaveBeenCalledOnce());
    const signal = run.mock.calls[0]![2];
    if (kind === 'deactivation') {
      await act(async () =>
        withPluginDeactivation({ installationId: target.installationId }, async () => {})
      );
    } else {
      if (kind === 'owner') user.ownerId = 'other';
      else row.installation.id = '01900000-0000-7000-8000-000000000004';
      refresh();
      await screen.findByText('未设为 KeeCo');
      expect(run.mock.calls[1]?.[3]).toEqual({
        ownerId: user.ownerId,
        installationId: row.installation.id
      });
    }
    expect(signal?.aborted).toBe(true);
    await act(async () => release(completed({ held: true })));
    expect(screen.queryByText('已设为 KeeCo')).toBeNull();
  }
);

it.each([
  ['iPhone', 'contacts.read', 'contacts', '选择联系人', '在系统选择器中调整可访问的联系人。'],
  ['iPhone', 'photos.read', 'photos', '重新选择', '在系统选择器中添加或移除项目。'],
  ['Android', 'photos.read', 'photos', '重新选择', '系统也可能提供允许全部访问的选项。']
] as const)(
  'opens the limited %s %s picker only for an explicit gesture and refreshes access',
  async (agent, action, permission, label, hint) => {
    vi.spyOn(navigator, 'userAgent', 'get').mockReturnValue(agent);
    capabilities.mockResolvedValue({
      actions: [action, 'access.read', 'access.request', 'access.select'],
      shared: false
    });
    let state: 'limited' | 'granted' = 'limited';
    let selectable = false;
    let release!: () => void;
    const selected = new Promise<void>((resolve) => {
      release = resolve;
    });
    run.mockImplementation(async (op) => {
      if (op === 'access.read')
        return completed({
          access: [
            { permission, state, ...(selectable && state === 'limited' ? { canSelect: true } : {}) }
          ]
        });
      if (op === 'access.select') {
        await selected;
        return { status: 'opened' };
      }
      return { status: 'completed', records: [] };
    });
    const pkg = {
      declaredCapabilities: [{ permissions: [{ resourceType: 'device', action }] }]
    } as unknown as PluginPackage;
    render(
      <QueryClientProvider client={new QueryClient()}>
        <MemoryRouter>
          <MobileDeviceAccess pkg={pkg} />
        </MemoryRouter>
      </QueryClientProvider>
    );
    await screen.findByText('部分允许');
    expect(screen.queryByRole('button', { name: label })).toBeNull();
    selectable = true;
    fireEvent(document, new Event('visibilitychange'));
    const open = await screen.findByRole('button', { name: label });
    expect(screen.getByText(hint)).toBeTruthy();
    const manage = screen.getByRole('button', { name: '在系统设置中管理' });
    expect(run.mock.calls.some(([op]) => op === 'access.select')).toBe(false);
    fireEvent.click(open);
    await waitFor(() => expect(run).toHaveBeenCalledWith('access.select', { permission }));
    await waitFor(() => expect((manage as HTMLButtonElement).disabled).toBe(true));
    fireEvent.click(open);
    expect(run.mock.calls.filter(([op]) => op === 'access.select')).toHaveLength(1);
    expect(run.mock.calls.some(([op]) => op === 'access.request')).toBe(false);
    state = 'granted';
    release();
    await screen.findByText('已允许');
    expect(screen.queryByRole('button', { name: label })).toBeNull();
  }
);

it.each([
  ['sms.read', '新短信到达时收下', true],
  ['calls.read', '有未接来电时收下', true],
  ['systemNotifications.read', '新通知到达时收下', false]
] as const)(
  'keeps the switch revocable while Android pauses communication signals (%s)',
  async (action, label, paused) => {
    vi.spyOn(navigator, 'userAgent', 'get').mockReturnValue('Android');
    capabilities.mockResolvedValue({
      actions: [action, 'scope.read', 'scope.write', 'signals.read'],
      communicationSignalsPaused: true,
      shared: false
    });
    run
      .mockResolvedValueOnce(completed({ scope: { subscribed: true } }))
      .mockResolvedValueOnce(completed({ scope: {} }));
    const pkg = {
      declaredCapabilities: [{ permissions: [{ resourceType: 'device', action }] }]
    } as unknown as PluginPackage;
    render(
      <QueryClientProvider client={new QueryClient()}>
        <MemoryRouter>
          <MobileDeviceAccess pkg={pkg} />
        </MemoryRouter>
      </QueryClientProvider>
    );
    const toggle = (await screen.findByRole('switch', { name: label })) as HTMLButtonElement;
    expect(screen.getByRole('link', { name: '查看设备状态与权限插件' }).getAttribute('href')).toBe(
      '/market/plugins?plugin=%40keeco%2Fplugins%2Fandroid-device-actions'
    );
    expect(Boolean(screen.queryByText(/后台接收已暂停/))).toBe(paused);
    expect(toggle.disabled).toBe(false);
    fireEvent.click(toggle);
    await waitFor(() => expect(toggle.getAttribute('aria-checked')).toBe('false'));
    expect(toggle.disabled).toBe(true);
  }
);

it.each([
  ['sms.read', 'sms', '新短信到达时收下'],
  ['calls.read', 'calls', '有未接来电时收下'],
  ['systemNotifications.read', 'notification-access', '新通知到达时收下']
] as const)(
  'rechecks %s subscriptions after returning from system settings',
  async (action, permission, label) => {
    vi.spyOn(navigator, 'userAgent', 'get').mockReturnValue('Android');
    capabilities.mockResolvedValue({
      actions: [action, 'access.read', 'scope.read', 'scope.write', 'signals.read'],
      shared: false
    });
    const apps = action === 'systemNotifications.read' ? { apps: ['example.clock'] } : {};
    let granted = true;
    run.mockImplementation(async (op) => {
      if (op === 'access.read')
        return completed({ access: [{ permission, state: granted ? 'granted' : 'denied' }] });
      if (op === 'scope.read') return completed({ scope: { ...apps, subscribed: true } });
      if (op === 'scope.write') return completed({ scope: apps });
      return { status: 'completed', records: [] };
    });
    const pkg = {
      declaredCapabilities: [{ permissions: [{ resourceType: 'device', action }] }]
    } as unknown as PluginPackage;
    render(
      <QueryClientProvider client={new QueryClient()}>
        <MemoryRouter>
          <MobileDeviceAccess pkg={pkg} />
        </MemoryRouter>
      </QueryClientProvider>
    );
    const toggle = (await screen.findByRole('switch', { name: label })) as HTMLButtonElement;
    await screen.findByText(/读取后移出队列。任务记录可能保留/);
    granted = false;
    fireEvent(document, new Event('visibilitychange'));
    await screen.findByText('接收已暂停。系统授权后恢复，仍可在这里取消订阅。');
    expect(screen.queryByText(/读取后移出队列。任务记录可能保留/)).toBeNull();
    expect(toggle.disabled).toBe(false);
    expect(toggle.getAttribute('aria-checked')).toBe('true');
    expect(run.mock.calls.some(([op]) => op === 'scope.write')).toBe(false);
    fireEvent.click(toggle);
    await screen.findByText('请先核对上方的系统授权。');
    expect(toggle.disabled).toBe(true);
    granted = true;
    fireEvent(document, new Event('visibilitychange'));
    await screen.findByText(/读取后移出队列。任务记录可能保留/);
    expect(toggle.disabled).toBe(false);
    expect(toggle.getAttribute('aria-checked')).toBe('false');
  }
);

it('retains an unsubscribe option without silently activating the Android inbox', async () => {
  vi.spyOn(navigator, 'userAgent', 'get').mockReturnValue('Android');
  capabilities.mockResolvedValue({
    actions: ['sms.read', 'scope.read', 'scope.write', 'signals.read'],
    signalInboxActive: false,
    shared: false
  });
  run
    .mockResolvedValueOnce(completed({ scope: { subscribed: true, days: 7 } }))
    .mockResolvedValueOnce(completed({ scope: { days: 7 } }));
  const pkg = {
    declaredCapabilities: [{ permissions: [{ resourceType: 'device', action: 'sms.read' }] }]
  } as unknown as PluginPackage;
  render(
    <QueryClientProvider client={new QueryClient()}>
      <MemoryRouter>
        <MobileDeviceAccess pkg={pkg} />
      </MemoryRouter>
    </QueryClientProvider>
  );
  const toggle = await screen.findByRole('switch', { name: '新短信到达时收下' });
  expect(screen.getByRole('link', { name: '查看插件' }).getAttribute('href')).toContain(
    'android-signals'
  );
  expect(screen.getByText('新内容接收已暂停，仍可在这里取消订阅。')).toBeTruthy();
  fireEvent.click(toggle);
  await waitFor(() =>
    expect(screen.queryByRole('switch', { name: '新短信到达时收下' })).toBeNull()
  );
  expect(run.mock.calls.filter(([action]) => action === 'scope.write')).toEqual([
    ['scope.write', { domain: 'sms', scope: { days: 7 } }]
  ]);
});

const screening = {
  host: 'android-call-screening',
  actions: [
    'screening.status',
    'screening.save',
    'screening.request',
    'screening.settings',
    'screening.remove'
  ]
} satisfies { host: string; actions: MobileDeviceAction[] };
const installer = {
  host: 'android-package-installer',
  actions: ['installer.status', 'installer.settings', 'installer.install', 'installer.jobs']
} satisfies { host: string; actions: MobileDeviceAction[] };
const dialer = {
  host: 'ios-dialer',
  actions: ['dialer.status', 'dialer.settings', 'dialer.call', 'dialer.history']
} satisfies { host: string; actions: MobileDeviceAction[] };
const rule = {
  ref: 'rule:123456789',
  number: '+12025550123',
  label: '项目测试',
  decision: 'allow'
} as const;
const when = '2026-12-19T10:00:00.000Z';
const testId = '01900000-0000-7000-8000-000000000045';
const button = (name: string) => screen.getByRole('button', { name }) as HTMLButtonElement;

const launcher = (android: boolean) => ({
  host: android ? 'android-launcher' : 'ios-launcher',
  actions: (android
    ? ['launcher.status', 'shortcut.pin', 'widget.pin', 'tile.add']
    : ['systemSearch.status', 'systemSearch.set']) satisfies MobileDeviceAction[],
  staleTime: 60_000
});

it.each([true, false])(
  'updates the four existing iOS search entries only on request (enabled=%s)',
  async (enabled) => {
    let preference: { enabled: boolean; legacy?: true } = { enabled: true, legacy: true };
    run.mockImplementation(async (action, input) => {
      if (action === 'systemSearch.set') preference = { enabled: input.enabled === true };
      return completed(preference);
    });
    mount(false, undefined, true, launcher(false));
    await screen.findByText('原有 4 项');
    expect(screen.getByText('相机、系统分享、日历、设备权限')).toBeTruthy();
    expect(screen.getByText('拍照、选照片、选文件')).toBeTruthy();
    expect(screen.getByText(/不索引会话或文件/)).toBeTruthy();
    expect(screen.getByText(/停用插件不会移除搜索入口/)).toBeTruthy();
    expect(run).toHaveBeenCalledExactlyOnceWith(
      'systemSearch.status',
      {},
      expect.any(AbortSignal),
      target
    );
    expect(button('更新为 7 个入口').disabled).toBe(false);
    expect(button('移除搜索入口').disabled).toBe(false);
    fireEvent.click(button(enabled ? '更新为 7 个入口' : '移除搜索入口'));
    expect(
      await screen.findByText(enabled ? '系统已接受添加请求。' : '系统已接受移除请求。')
    ).toBeTruthy();
    expect(await screen.findByText(enabled ? '已启用 7 项' : '未启用')).toBeTruthy();
    expect(screen.queryByText('原有 4 项')).toBeNull();
    expect(screen.queryByText('更新为 7 个入口')).toBeNull();
    expect(screen.getByText(enabled ? '移除搜索入口' : '添加搜索入口')).toBeTruthy();
    expect(run.mock.calls.filter(([action]) => action === 'systemSearch.set')).toEqual([
      ['systemSearch.set', { enabled }, expect.any(AbortSignal), target]
    ]);
    await waitFor(() =>
      expect(run.mock.calls.filter(([action]) => action === 'systemSearch.status')).toHaveLength(2)
    );
  }
);

it('withholds iOS search changes until a valid preference is read and refuses contradictory results', async () => {
  run
    .mockResolvedValueOnce(completed({ enabled: false, legacy: true }))
    .mockResolvedValue(completed({ enabled: false }));
  mount(false, undefined, true, launcher(false));
  await screen.findByText('暂时无法核对');
  expect(screen.queryByText('添加搜索入口')).toBeNull();
  expect(screen.queryByText('移除搜索入口')).toBeNull();
  fireEvent.click(button('重新核对'));
  fireEvent.click(await screen.findByText('添加搜索入口'));
  expect(await screen.findByText('无法核实操作结果，请重新核对。')).toBeTruthy();
  expect(screen.queryByText('系统已接受添加请求。')).toBeNull();
  expect(screen.queryByText('已启用 7 项')).toBeNull();
  expect(run.mock.calls.filter(([action]) => action === 'systemSearch.set')).toHaveLength(1);
});

it('withholds draft destinations on older Android hosts and never treats invalid pin counts as zero', async () => {
  const { row, refresh } = mount(
    true,
    ['shortcut.pin', 'widget.pin', 'tile.add'],
    true,
    launcher(true)
  );
  await waitFor(() => expect(capabilities).toHaveBeenCalledOnce());
  expect(screen.queryByText('在系统中添加')).toBeNull();
  expect(run).not.toHaveBeenCalled();
  capabilities.mockResolvedValue({ actions: ['launcher.status'], shared: false });
  run
    .mockResolvedValueOnce(completed({ pinned: ['file', 'file'], widgets: 1 }))
    .mockResolvedValueOnce(completed({ pinned: ['photo'], widgets: 2 }));
  row.installation.controlVersion = 2;
  refresh();
  expect(await screen.findByText('暂时无法核对系统入口。')).toBeTruthy();
  expect(screen.queryByText('0 个')).toBeNull();
  expect(screen.queryByText('未发现')).toBeNull();
  fireEvent.click(button('重新核对'));
  expect(await screen.findByText('2 个')).toBeTruthy();
  expect(screen.getByText('拍照')).toBeTruthy();
  expect(screen.queryByText('在系统中添加')).toBeNull();
  expect(run.mock.calls.map(([action]) => action)).toEqual(['launcher.status', 'launcher.status']);
});

it('submits only the selected Android destination, keeps widget input empty, and checks actual pins on return', async () => {
  let pinned = false;
  run.mockImplementation(async (action) => {
    if (action === 'launcher.status')
      return completed(
        pinned ? { pinned: ['home', 'photos'], widgets: 1 } : { pinned: [], widgets: 0 }
      );
    return action === 'tile.add' ? { status: 'completed' } : { status: 'opened' };
  });
  mount(true, undefined, true, launcher(true));
  await screen.findByText('未发现');
  expect(run).toHaveBeenCalledExactlyOnceWith(
    'launcher.status',
    {},
    expect.any(AbortSignal),
    target
  );
  expect(screen.getByText('0 个')).toBeTruthy();
  expect(screen.getByText(/只加入本机新草稿，不会自动发送/)).toBeTruthy();
  const submit = async (message: string) => {
    await waitFor(() => expect(button('在系统中添加').disabled).toBe(false));
    fireEvent.click(button('在系统中添加'));
    await screen.findByText(message);
  };
  const handedOff = '已请求添加。请在桌面确认后重新核对。';
  await submit(handedOff);
  await choose('点击后', '选照片');
  await submit(handedOff);
  await choose('添加位置', '桌面小组件');
  expect(screen.queryByLabelText('点击后')).toBeNull();
  expect(screen.getByText('主页、拍照、选照片、选文件')).toBeTruthy();
  await submit(handedOff);
  expect(screen.getByText('未发现')).toBeTruthy();
  expect(screen.getByText('0 个')).toBeTruthy();
  await choose('添加位置', '快捷设置磁贴');
  await choose('点击后', '选文件');
  await submit('系统已确认磁贴在快捷设置中。');
  expect(run.mock.calls.filter(([action]) => action !== 'launcher.status')).toEqual([
    ['shortcut.pin', {}, expect.any(AbortSignal), target],
    ['shortcut.pin', { destination: 'photos' }, expect.any(AbortSignal), target],
    ['widget.pin', {}, expect.any(AbortSignal), target],
    ['tile.add', { destination: 'file' }, expect.any(AbortSignal), target]
  ]);
  pinned = true;
  fireEvent(document, new Event('visibilitychange'));
  expect(await screen.findByText('打开 KeeCo、选照片')).toBeTruthy();
  expect(screen.getByText('1 个')).toBeTruthy();
  expect(screen.getByText('磁贴状态请在快捷设置中查看。')).toBeTruthy();
});

it.each([false, true])(
  'only checks launcher settings for a matching approved local installation (Android=%s)',
  async (android) => {
    const { row, refresh } = mount(android, undefined, false, launcher(android));
    await waitFor(() => expect(capabilities).toHaveBeenCalled());
    const title = android ? '主屏幕与快捷设置' : '系统搜索';
    expect(screen.queryByText(title)).toBeNull();
    row.codeApproved = true;
    row.installation.observedState = 'installed_disabled';
    refresh();
    expect(screen.queryByText(title)).toBeNull();
    row.installation.observedState = 'active';
    user.kind = 'account';
    refresh();
    expect(screen.queryByText(title)).toBeNull();
    user.kind = 'local-owner';
    const original = row.revision;
    row.revision = { ...original, digest: 'sha256:' + 'b'.repeat(64) };
    refresh();
    expect(screen.queryByText(title)).toBeNull();
    expect(run).not.toHaveBeenCalled();
    row.revision = original;
    run.mockResolvedValue(completed(android ? { pinned: [], widgets: 0 } : { enabled: false }));
    refresh();
    await screen.findByText(android ? '未发现' : '未启用');
    expect(run).toHaveBeenCalledExactlyOnceWith(
      android ? 'launcher.status' : 'systemSearch.status',
      {},
      expect.any(AbortSignal),
      target
    );
  }
);

it('cancels an outstanding search preference change at plugin stop and ignores its late result', async () => {
  let resolve!: (result: MobileDeviceResult) => void;
  run.mockResolvedValueOnce(completed({ enabled: false })).mockImplementationOnce(
    () =>
      new Promise((done) => {
        resolve = done;
      })
  );
  mount(false, undefined, true, launcher(false));
  fireEvent.click(await screen.findByText('添加搜索入口'));
  expect(button('添加搜索入口').disabled).toBe(true);
  await act(async () =>
    withPluginDeactivation({ installationId: target.installationId }, async () => {})
  );
  expect(run.mock.calls[1]![2]?.aborted).toBe(true);
  await act(async () => resolve(completed({ enabled: true })));
  fireEvent(document, new Event('visibilitychange'));
  expect(run).toHaveBeenCalledTimes(2);
  expect(screen.queryByText('系统已接受添加请求。')).toBeNull();
  expect(screen.queryByText('已启用 7 项')).toBeNull();
});

const health = (android: boolean) => ({
  host: android ? 'android-health' : 'ios-health',
  actions: ['health.steps', 'health.summary'] satisfies MobileDeviceAction[]
});

it.each([true, false])(
  'queries local health only on demand for the selected installation (Android=%s)',
  async (android) => {
    const now = new Date(2026, 11, 19, 13, 45, 30);
    const today = new Date(2026, 11, 19).toISOString();
    const source = android ? 'org.example.tracker' : 'Private tracker';
    vi.setSystemTime(now);
    try {
      run
        .mockResolvedValueOnce(completed({ unit: 'steps', value: 0 }))
        .mockResolvedValueOnce(completed({ unit: 'steps' }))
        .mockResolvedValueOnce(
          completed({
            unit: 'bpm',
            count: 2,
            value: 78.5,
            sources: [source],
            sourcesTruncated: true
          })
        );
      const { client } = mount(android, undefined, true, health(android));
      const read = await screen.findByRole('button', { name: '查看汇总' });
      expect(screen.getByText(/结果不发给会话或模型/)).toBeTruthy();
      expect(run).not.toHaveBeenCalled();
      fireEvent.click(read);
      await screen.findByText('0 步');
      expect(run).toHaveBeenCalledExactlyOnceWith(
        'health.steps',
        { startAt: today, endAt: now.toISOString() },
        expect.any(AbortSignal),
        target
      );
      await choose('时间范围', '昨天');
      expect(screen.queryByText('0 步')).toBeNull();
      fireEvent.click(read);
      await screen.findByText('没有可见数据');
      expect(screen.getByText(/不能当作零/)).toBeTruthy();
      expect(run).toHaveBeenNthCalledWith(
        2,
        'health.steps',
        { startAt: new Date(2026, 11, 18).toISOString(), endAt: today },
        expect.any(AbortSignal),
        target
      );
      await choose('指标', '平均心率');
      expect(screen.queryByText('没有可见数据')).toBeNull();
      await choose('时间范围', '过去 7 天');
      fireEvent.click(screen.getByRole('switch', { name: '显示数据来源' }));
      expect(run).toHaveBeenCalledTimes(2);
      fireEvent.click(read);
      await screen.findByText(source);
      expect(screen.getByText(/78[.,]5 次\/分钟/)).toBeTruthy();
      expect(screen.getByText('系统未提供完整来源。')).toBeTruthy();
      expect(run).toHaveBeenNthCalledWith(
        3,
        'health.summary',
        {
          startAt: new Date(now.getTime() - 7 * 86400000).toISOString(),
          endAt: now.toISOString(),
          kind: 'heartRate',
          includeSources: true
        },
        expect.any(AbortSignal),
        target
      );
      expect(JSON.stringify(client.getQueriesData({}))).not.toMatch(
        /78\.5|Private tracker|org\.example\.tracker/
      );
      fireEvent.click(button('清除显示'));
      expect(screen.queryByText(source)).toBeNull();
      expect(screen.queryByText('本次结果')).toBeNull();
      expect(run).toHaveBeenCalledTimes(3);
    } finally {
      vi.useRealTimers();
    }
  }
);

it('guides a denied Health Connect request to system permissions without reading again', async () => {
  run.mockRejectedValueOnce(new Error('permission_denied', { cause: 'permission_denied' }));
  mount(true, undefined, true, health(true));
  fireEvent.click(await screen.findByRole('button', { name: '查看汇总' }));
  expect(await screen.findByText(/Health Connect 的“应用权限”/)).toBeTruthy();
  expect(run).toHaveBeenCalledTimes(1);
});

it('rejects unrequested source names, wrong units and too many sources without retrying a health query', async () => {
  run
    .mockResolvedValueOnce(completed({ unit: 'steps', value: 7, sources: ['private source'] }))
    .mockResolvedValueOnce(
      completed({
        unit: 'steps',
        value: 7,
        sources: Array.from({ length: 13 }, (_, i) => 'private source ' + i)
      })
    )
    .mockResolvedValueOnce(completed({ unit: 'kg', count: 1, value: 37 }))
    .mockResolvedValueOnce({ status: 'cancelled' })
    .mockRejectedValueOnce(new Error('健康查询超时，请稍后重试。'));
  mount(true, undefined, true, health(true));
  const read = await screen.findByRole('button', { name: '查看汇总' });
  for (const step of ['no sources', 'too many', 'wrong metric']) {
    if (step === 'too many') fireEvent.click(screen.getByRole('switch', { name: '显示数据来源' }));
    if (step === 'wrong metric') await choose('指标', '平均心率');
    fireEvent.click(read);
    await screen.findByText('无法核实本次查询结果。');
    expect(screen.queryByText('本次结果')).toBeNull();
    expect(screen.queryByText(/private source/)).toBeNull();
  }
  fireEvent.click(read);
  await screen.findByText('已取消查询');
  fireEvent.click(read);
  await screen.findByText('健康查询超时，请稍后重试。');
  expect(run).toHaveBeenCalledTimes(5);
});

it('clears private readings on hide and aborts an outstanding read on plugin deactivation', async () => {
  let release!: (result: MobileDeviceResult) => void;
  const reading = completed({ unit: 'steps', value: 93, sources: ['private tracker'] });
  run.mockResolvedValueOnce(reading).mockImplementationOnce(
    () =>
      new Promise((resolve) => {
        release = resolve;
      })
  );
  mount(false, ['health.steps'], true, health(false));
  const read = await screen.findByRole('button', { name: '查看汇总' });
  expect(screen.queryByRole('option', { name: '平均心率' })).toBeNull();
  fireEvent.click(screen.getByRole('switch', { name: '显示数据来源' }));
  fireEvent.click(read);
  await screen.findByText('private tracker');
  const hidden = vi.spyOn(document, 'hidden', 'get').mockReturnValue(true);
  fireEvent(document, new Event('visibilitychange'));
  expect(screen.queryByText('private tracker')).toBeNull();
  hidden.mockReturnValue(false);
  fireEvent(document, new Event('visibilitychange'));
  expect(run).toHaveBeenCalledOnce();
  fireEvent.click(read);
  expect(button('等待手机确认').disabled).toBe(true);
  await act(async () =>
    withPluginDeactivation({ installationId: target.installationId }, async () => {})
  );
  expect(run.mock.calls[1]![2]?.aborted).toBe(true);
  await act(async () => release(reading));
  expect(button('查看汇总').disabled).toBe(true);
  expect(screen.queryByText('本次结果')).toBeNull();
});

it('only exposes confirmed local health capabilities for an active signed-in owner', async () => {
  const { row, refresh } = mount(false, ['health.summary'], false, health(false));
  await waitFor(() => expect(capabilities).toHaveBeenCalled());
  expect(screen.queryByText('查看汇总')).toBeNull();
  row.codeApproved = true;
  refresh();
  await screen.findByText('查看汇总');
  expect(screen.queryByRole('option', { name: '步数合计' })).toBeNull();
  user.kind = 'account';
  refresh();
  expect(screen.queryByText('查看汇总')).toBeNull();
  expect(run).not.toHaveBeenCalled();
});

it('requires the Android screening role to save an exact number, then allows removal after revocation', async () => {
  const empty = { held: false, rules: [], recent: [] };
  const saved = {
    held: true,
    rules: [rule],
    recent: [{ ref: rule.ref, at: when, decision: rule.decision }]
  };
  run
    .mockResolvedValueOnce(completed(empty))
    .mockResolvedValueOnce(completed({ ...empty, held: true }))
    .mockResolvedValueOnce(completed(saved))
    .mockResolvedValueOnce(completed({ ...saved, held: false }))
    .mockResolvedValueOnce(completed(empty));
  mount(true, undefined, true, screening);
  await screen.findByText('设为筛选应用');
  expect(screen.queryByText('添加规则')).toBeNull();
  fireEvent.click(button('设为筛选应用'));
  fireEvent.click(await screen.findByText('添加规则'));
  fireEvent.change(screen.getByLabelText('标签'), { target: { value: ' 项目测试 ' } });
  for (const value of ['*123#', '1+2', '1', '+1202555012345678']) {
    fireEvent.change(screen.getByLabelText('完整号码'), { target: { value } });
    expect(button('保存规则').disabled).toBe(true);
  }
  fireEvent.change(screen.getByLabelText('完整号码'), { target: { value: '+1 (202) 555-0123' } });
  fireEvent.click(button('保存规则'));
  await screen.findByText('已请求放行');
  expect(run).toHaveBeenLastCalledWith(
    'screening.save',
    { number: rule.number, label: rule.label, decision: rule.decision },
    expect.any(AbortSignal),
    target
  );
  fireEvent.click(button('编辑'));
  expect(button('移除').disabled).toBe(true);
  fireEvent.click(button('刷新状态'));
  await screen.findByText('未设为 KeeCo');
  expect(screen.queryByText('保存规则')).toBeNull();
  fireEvent.click(button('移除'));
  await screen.findByText('规则已移除。');
  expect(run).toHaveBeenLastCalledWith(
    'screening.remove',
    { ref: rule.ref },
    expect.any(AbortSignal),
    target
  );
  expect(screen.queryByText('已请求放行')).toBeNull();
});

it('cannot overwrite a replaced screening rule from a stale editor', async () => {
  run
    .mockResolvedValueOnce(completed({ held: true, rules: [rule], recent: [] }))
    .mockResolvedValueOnce(
      completed({ held: true, rules: [{ ...rule, ref: 'replacement' }], recent: [] })
    );
  mount(true, undefined, true, screening);
  fireEvent.click(await screen.findByText('编辑'));
  fireEvent.click(button('刷新状态'));
  await screen.findByText('规则已变更，请取消编辑后重新选择。');
  expect(button('保存规则').disabled).toBe(true);
});

it('rechecks install access on return but requires a separate choice for an APK and for history', async () => {
  const installed = { ref: testId, state: 'completed' } as const;
  run
    .mockResolvedValueOnce(completed({ allowed: false }))
    .mockResolvedValueOnce({ status: 'opened' })
    .mockResolvedValueOnce(completed({ allowed: true }))
    .mockResolvedValueOnce(completed(installed))
    .mockResolvedValueOnce(
      completed({
        jobs: [
          { ...installed, versionCode: '2', packageName: 'org.example.reader', createdAt: when }
        ],
        truncated: false
      })
    );
  mount(true, undefined, true, installer);
  fireEvent.click(await screen.findByText('管理安装来源权限'));
  expect(screen.queryByText('选择 APK')).toBeNull();
  await screen.findByText(/已打开系统设置/);
  window.dispatchEvent(new Event('focus'));
  await screen.findByText('选择 APK');
  expect(run.mock.calls.map(([name]) => name)).toEqual([
    'installer.status',
    'installer.settings',
    'installer.status'
  ]);
  fireEvent.click(button('选择 APK'));
  await screen.findByText(/系统已确认安装。任务编号末 12 位为 000000000045/);
  expect(run).toHaveBeenLastCalledWith('installer.install', {}, expect.any(AbortSignal), target);
  expect(screen.queryByText('org.example.reader')).toBeNull();
  fireEvent.click(button('查看安装记录'));
  await screen.findByText('org.example.reader');
  expect(screen.getByText('已安装')).toBeTruthy();
  expect(run).toHaveBeenLastCalledWith('installer.jobs', {}, expect.any(AbortSignal), target);
  fireEvent.click(button('收起'));
  expect(screen.queryByText('org.example.reader')).toBeNull();
});
it('does not report an unconfirmed installation as successful', async () => {
  run
    .mockResolvedValueOnce(completed({ allowed: true }))
    .mockResolvedValueOnce({ status: 'opened' });
  mount(true, undefined, true, installer);
  fireEvent.click(await screen.findByText('选择 APK'));
  await screen.findByText('暂时无法核实系统状态');
  expect(screen.queryByText(/系统已确认安装/)).toBeNull();
});
it('fetches recent calls only on request and never dials from a history row or silently switches lines', async () => {
  const line = { ref: testId, label: '主号' };
  const alt = { ref: target.installationId, label: '副号' };
  run
    .mockResolvedValueOnce(completed({ lines: [line], truncated: false }))
    .mockResolvedValueOnce(
      completed({
        calls: [
          {
            ref: testId,
            at: when,
            number: rule.number,
            direction: 'incoming',
            status: 'missed',
            durationSeconds: 0
          }
        ],
        truncated: false
      })
    )
    .mockResolvedValueOnce(completed({ lines: [alt], truncated: false }))
    .mockResolvedValueOnce({ status: 'opened' });
  mount(false, undefined, true, dialer);
  await screen.findByText('查看近期通话');
  expect(run).toHaveBeenCalledExactlyOnceWith('dialer.status', {}, expect.any(AbortSignal), target);
  fireEvent.change(screen.getByLabelText('电话号码'), { target: { value: '911' } });
  expect(button('核对并拨号').disabled).toBe(true);
  fireEvent.click(button('查看近期通话'));
  fireEvent.click(await screen.findByText('填入号码'));
  expect(run).toHaveBeenCalledTimes(2);
  expect((screen.getByLabelText('电话号码') as HTMLInputElement).value).toBe(rule.number);
  fireEvent.click(button('刷新线路'));
  await screen.findByText('所选线路已不可用，请刷新并重新选择。');
  expect(button('核对并拨号').disabled).toBe(true);
  await choose('蜂窝线路', '1 · 副号');
  fireEvent.click(button('核对并拨号'));
  await screen.findByText('已交给系统拨号，无法确认是否接通。');
  expect(run).toHaveBeenLastCalledWith(
    'dialer.call',
    { line: alt.ref, number: rule.number },
    expect.any(AbortSignal),
    target
  );
  expect(screen.queryByText('填入号码')).toBeNull();
});
it('shows why dialing is unavailable without a SIM', async () => {
  run.mockResolvedValueOnce(completed({ lines: [], truncated: false }));
  mount(false, undefined, true, dialer);
  await screen.findByText(/当前没有可用的蜂窝线路/);
  expect(screen.queryByText('核对并拨号')).toBeNull();
  expect(run).toHaveBeenCalledOnce();
});

const phoneApp = {
  host: 'android-phone',
  actions: ['phoneApp.status', 'phoneApp.request', 'phoneApp.open', 'phoneApp.settings']
} satisfies { host: string; actions: MobileDeviceAction[] };
const messageApp = {
  host: 'android-messaging',
  actions: ['messageApp.status', 'messageApp.request', 'messageApp.open', 'messageApp.settings']
} satisfies { host: string; actions: MobileDeviceAction[] };
const carrier = {
  host: 'ios-carrier-messaging',
  actions: ['carrier.status', 'carrier.open', 'carrier.settings']
} satisfies { host: string; actions: MobileDeviceAction[] };

it.each([
  [
    phoneApp,
    { canCall: false, fullScreenAllowed: false },
    '设为默认电话',
    '打开拨号盘',
    '已打开拨号盘。',
    '全屏来电'
  ],
  [
    messageApp,
    { canRead: true, canSend: false },
    '设为默认短信',
    '打开收件箱',
    '已打开收件箱。',
    '发送短信'
  ]
] as const)(
  'separates role selection, permissions and native handoff for $host',
  async (plug, grants, choose, open, notice, permission) => {
    const initial = { ...grants, held: false, additionalGrants: [], notificationsEnabled: false };
    const [status, request, launch, settings] = plug.actions;
    run
      .mockResolvedValueOnce(completed(initial))
      .mockResolvedValueOnce({ status: 'cancelled' })
      .mockResolvedValueOnce(completed(initial))
      .mockResolvedValueOnce(
        completed({ ...initial, held: true, additionalGrants: ['camera', 'microphone'] })
      )
      .mockResolvedValueOnce({ status: 'opened' })
      .mockResolvedValueOnce({ status: 'opened' })
      .mockResolvedValueOnce(completed(initial));
    mount(true, undefined, true, plug);
    await screen.findByText('未设为 KeeCo');
    expect(run).toHaveBeenCalledExactlyOnceWith(status, {}, expect.any(AbortSignal), target);
    expect(screen.getByText(/Android 可能同时授予/)).toBeTruthy();
    expect(screen.getByText(/停用插件或退出账号后/)).toBeTruthy();
    expect(screen.queryByText(open)).toBeNull();
    fireEvent.click(button(choose));
    await screen.findByText('操作已取消。');
    expect(screen.queryByText(open)).toBeNull();
    fireEvent.click(button(choose));
    await screen.findByText('已设为 KeeCo');
    expect(screen.getByText(permission)).toBeTruthy();
    expect(screen.getByText(/KeeCo 还拥有相机、麦克风等权限/)).toBeTruthy();
    expect(screen.getAllByText('未允许').length).toBeGreaterThanOrEqual(2);
    fireEvent.click(button(open));
    await screen.findByText(notice);
    expect(run).toHaveBeenLastCalledWith(launch, {}, expect.any(AbortSignal), target);
    fireEvent.click(button('系统设置'));
    await screen.findByText(/已打开系统设置/);
    expect(screen.queryByText(open)).toBeNull();
    window.dispatchEvent(new Event('focus'));
    await screen.findByText('未设为 KeeCo');
    expect(run.mock.calls.map(([action]) => action)).toEqual([
      status,
      request,
      status,
      request,
      launch,
      settings,
      status
    ]);
    expect(screen.queryByText(open)).toBeNull();
  }
);

it('does not accept an unverified default phone role', async () => {
  const initial = completed({
    held: false,
    additionalGrants: [],
    notificationsEnabled: true,
    canCall: true,
    fullScreenAllowed: true
  });
  run.mockResolvedValue(initial);
  mount(true, undefined, true, phoneApp);
  fireEvent.click(await screen.findByText('设为默认电话'));
  await screen.findByText('暂时无法核实系统状态');
  expect(screen.queryByText('打开拨号盘')).toBeNull();
});

it('opens the protected carrier inbox separately from configuring service and checking each line capability', async () => {
  const initial = {
    configured: false,
    notification: 'denied',
    sms: false,
    mms: false,
    rcs: false
  } as const;
  run
    .mockResolvedValueOnce(completed(initial))
    .mockResolvedValueOnce({ status: 'cancelled' })
    .mockResolvedValueOnce(completed(initial))
    .mockResolvedValueOnce({ status: 'opened' })
    .mockResolvedValueOnce(
      completed({ ...initial, configured: true, notification: 'authorized', sms: true, mms: true })
    )
    .mockResolvedValueOnce({ status: 'opened' });
  mount(false, undefined, true, carrier);
  await screen.findByText('未配置');
  expect(screen.getAllByText('不可用')).toHaveLength(3);
  expect(run).toHaveBeenCalledExactlyOnceWith(
    'carrier.status',
    {},
    expect.any(AbortSignal),
    target
  );
  fireEvent.click(button('打开收件箱'));
  await screen.findByText('操作已取消。');
  expect(screen.queryByText('已打开收件箱。')).toBeNull();
  fireEvent.click(button('默认应用设置'));
  await screen.findByText(/已打开系统设置/);
  window.dispatchEvent(new Event('focus'));
  await screen.findByText('已配置');
  expect(screen.getAllByText('可用')).toHaveLength(2);
  expect(screen.getByText('不可用')).toBeTruthy();
  fireEvent.click(button('打开收件箱'));
  await screen.findByText('已打开收件箱。');
  expect(run.mock.calls.map(([action]) => action)).toEqual([
    'carrier.status',
    'carrier.open',
    'carrier.status',
    'carrier.settings',
    'carrier.status',
    'carrier.open'
  ]);
  expect(run).toHaveBeenLastCalledWith('carrier.open', {}, expect.any(AbortSignal), target);
});

it('rejects a carrier status containing message content', async () => {
  const response = {
    configured: true,
    notification: 'authorized',
    sms: true,
    mms: true,
    rcs: true,
    body: 'private body'
  } as const;
  run.mockResolvedValue(completed(response));
  mount(false, undefined, true, carrier);
  await screen.findByText('暂时无法核实系统状态');
  expect(screen.queryByText('private body')).toBeNull();
  expect(screen.queryByText('打开收件箱')).toBeNull();
});

const zoom = {
  host: 'android-accessibility',
  actions: ['magnifier.status', 'magnifier.settings', 'magnifier.set', 'magnifier.reset']
} satisfies { host: string; actions: MobileDeviceAction[] };
const policy = {
  host: 'android-device-policy',
  actions: ['devicePolicy.status', 'devicePolicy.capture']
} satisfies { host: string; actions: MobileDeviceAction[] };

it('explains the accessibility service before opening settings and leaves another magnifier alone', async () => {
  const disconnected = { connected: false, active: false, controlled: false, scale: 1 };
  run
    .mockResolvedValueOnce(completed(disconnected))
    .mockResolvedValueOnce({ status: 'opened' })
    .mockResolvedValueOnce(completed({ ...disconnected, connected: true, active: true, scale: 3 }));
  mount(true, undefined, true, zoom);
  await screen.findByText(/不读取屏幕内容/);
  expect(run).toHaveBeenCalledExactlyOnceWith(
    'magnifier.status',
    {},
    expect.any(AbortSignal),
    target
  );
  fireEvent.click(button('同意并前往设置'));
  await screen.findByText(/已打开系统设置/);
  expect(run).toHaveBeenCalledTimes(2);
  fireEvent.click(button('刷新状态'));
  await screen.findByText(/系统或其他服务正在放大/);
  expect(screen.queryByText('还原屏幕')).toBeNull();
  expect(screen.queryByText('2×')).toBeNull();
  expect(run).toHaveBeenLastCalledWith('magnifier.status', {}, expect.any(AbortSignal), target);
});

it('uses the system-reported level and only offers reset while in control', async () => {
  const initial = { connected: true, active: false, controlled: false, scale: 1 };
  run
    .mockResolvedValueOnce(completed(initial))
    .mockResolvedValueOnce(completed({ ...initial, active: true, controlled: true, scale: 2.5 }))
    .mockResolvedValueOnce(completed(initial));
  mount(true, undefined, true, zoom);
  await screen.findByText('3×');
  expect(screen.queryByText('还原屏幕')).toBeNull();
  fireEvent.click(button('3×'));
  await screen.findByText('实际放大倍率为 2.5×。');
  expect(run).toHaveBeenLastCalledWith(
    'magnifier.set',
    { scale: 3 },
    expect.any(AbortSignal),
    target
  );
  fireEvent.click(button('还原屏幕'));
  await screen.findByText('已还原屏幕。');
  expect(screen.queryByText('还原屏幕')).toBeNull();
});

it('keeps work scope on a policy change and reports remaining restrictions after removal', async () => {
  const work = { scope: 'work', captureBlocked: true, captureEnforced: true } as const;
  run
    .mockResolvedValueOnce(completed(work))
    .mockResolvedValueOnce({ status: 'cancelled' })
    .mockResolvedValueOnce(completed(work))
    .mockResolvedValueOnce(completed({ ...work, captureBlocked: false }));
  mount(true, undefined, true, policy);
  await screen.findByText('当前工作资料');
  fireEvent.click(button('撤回屏幕限制'));
  await screen.findByText('操作已取消。');
  expect(run).toHaveBeenLastCalledWith('devicePolicy.status', {}, expect.any(AbortSignal), target);
  fireEvent.click(button('撤回屏幕限制'));
  await screen.findByText('其他系统限制仍然生效。');
  expect(run).toHaveBeenLastCalledWith(
    'devicePolicy.capture',
    { scope: 'work', blocked: false },
    expect.any(AbortSignal),
    target
  );
  expect(screen.getByText('已限制')).toBeTruthy();
});
it('rejects a policy result for a different owner scope and does not repeat the write', async () => {
  const work = { scope: 'work', captureBlocked: false, captureEnforced: false } as const;
  run
    .mockResolvedValueOnce(completed(work))
    .mockResolvedValueOnce(
      completed({ scope: 'device', captureBlocked: true, captureEnforced: true })
    );
  mount(true, undefined, true, policy);
  await screen.findByText('当前工作资料');
  fireEvent.click(button('限制屏幕捕获'));
  await screen.findByText(/无法核实策略是否已生效/);
  expect(screen.queryByText('撤回屏幕限制')).toBeNull();
  expect(run).toHaveBeenCalledTimes(2);
});

it.each([
  [false, zoom],
  [false, policy],
  [true, dialer],
  [true, carrier],
  [false, phoneApp],
  [false, messageApp],
  [false, installer],
  [false, screening]
] as const)('ignores a cross-platform plugin when Android is %s', async (android, plug) => {
  mount(android, undefined, true, plug);
  await act(async () => {});
  expect(run).not.toHaveBeenCalled();
});

it('distinguishes the saved network from the default route without collecting credentials', async () => {
  const state = { connected: true, validated: true };
  run
    .mockResolvedValueOnce(completed(state))
    .mockResolvedValueOnce(completed({ outcome: 'saved', target: 'different' }))
    .mockResolvedValueOnce(completed(state))
    .mockResolvedValueOnce({ status: 'opened' })
    .mockResolvedValueOnce(completed({ connected: false, validated: false }));
  mount(true, undefined, true, {
    host: 'android-wifi',
    actions: ['wifiSetup.status', 'wifiSetup.settings', 'wifiSetup.save']
  });
  fireEvent.click(await screen.findByText('添加网络'));
  await screen.findByText('系统已保存网络。 当前连接的是其他网络。');
  expect(screen.getByText('系统已验证')).toBeTruthy();
  expect(run).toHaveBeenNthCalledWith(2, 'wifiSetup.save', {}, expect.any(AbortSignal), target);
  expect(screen.queryByRole('textbox')).toBeNull();
  fireEvent.click(button('选择网络'));
  await screen.findByText(/已打开系统设置/);
  window.dispatchEvent(new Event('focus'));
  await screen.findByText('未使用 Wi-Fi');
  expect(run.mock.calls.map(([op]) => op)).toEqual([
    'wifiSetup.status',
    'wifiSetup.save',
    'wifiSetup.status',
    'wifiSetup.settings',
    'wifiSetup.status'
  ]);
});

it.each([
  [false, true],
  [true, false]
])(
  'hides an unavailable iPhone join action when advertised=%s and canJoin=%s',
  async (advertised, canJoin) => {
    run.mockResolvedValueOnce(completed({ connected: null, canJoin }));
    mount(false, advertised ? undefined : ['wifiNetwork.status'], true, {
      host: 'ios-wifi',
      actions: ['wifiNetwork.status', 'wifiNetwork.join']
    });
    await screen.findByText('此版本不可用');
    expect(screen.queryByRole('button', { name: '临时加入网络' })).toBeNull();
    expect(run).toHaveBeenCalledExactlyOnceWith(
      'wifiNetwork.status',
      {},
      expect.any(AbortSignal),
      target
    );
  }
);

it('distinguishes iOS acceptance from verification of the target network', async () => {
  const state = { connected: true, canJoin: true } as const;
  run
    .mockResolvedValueOnce(completed(state))
    .mockResolvedValueOnce(completed({ ...state, result: 'submitted' }))
    .mockResolvedValueOnce(completed({ ...state, result: 'verified' }));
  mount(false, undefined, true, {
    host: 'ios-wifi',
    actions: ['wifiNetwork.status', 'wifiNetwork.join']
  });
  fireEvent.click(await screen.findByText('临时加入网络'));
  await screen.findByText(/已提交临时加入请求/);
  expect(screen.queryByText('已核实连接到指定网络。')).toBeNull();
  expect(run).toHaveBeenLastCalledWith('wifiNetwork.join', {}, expect.any(AbortSignal), target);
  fireEvent.click(button('临时加入网络'));
  await screen.findByText('已核实连接到指定网络。');
});

it('drops the paired device name on hide and refreshes only permissions on return', async () => {
  const state = { enabled: true, connectGranted: true, scanGranted: false };
  run
    .mockResolvedValueOnce(completed(state))
    .mockResolvedValueOnce(completed({ name: 'My sensor', level: 0 }))
    .mockResolvedValue(completed(state));
  mount(true, undefined, true, {
    host: 'android-bluetooth-le',
    actions: ['ble.status', 'ble.battery']
  });
  fireEvent.click(await screen.findByText('选择已配对设备'));
  await screen.findByText('My sensor');
  expect(screen.getByText('0%')).toBeTruthy();
  expect(run).toHaveBeenNthCalledWith(2, 'ble.battery', {}, expect.any(AbortSignal), target);
  const hidden = vi.spyOn(document, 'hidden', 'get').mockReturnValue(true);
  fireEvent(document, new Event('visibilitychange'));
  expect(screen.queryByText('My sensor')).toBeNull();
  hidden.mockReturnValue(false);
  fireEvent(document, new Event('visibilitychange'));
  await waitFor(() => expect(run).toHaveBeenCalledTimes(4));
  expect(run.mock.calls.map(([op]) => op)).toEqual([
    'ble.status',
    'ble.battery',
    'ble.status',
    'ble.status'
  ]);
});

it('renders a signed-down catalog with a status action alone and no history query', async () => {
  run.mockResolvedValueOnce(completed({ connected: true, canJoin: false }));
  mount(false, ['wifiNetwork.status', 'accesses.read'], true, {
    host: 'ios-wifi',
    actions: ['wifiNetwork.status']
  });
  expect(await screen.findByText('此版本不可用')).toBeTruthy();
  expect(run).toHaveBeenCalledExactlyOnceWith(
    'wifiNetwork.status',
    {},
    expect.any(AbortSignal),
    target
  );
});
const nfcPlugin = { host: 'android-nfc', actions: ['nfcTag.status', 'nfcTag.write'] } satisfies {
  host: string;
  actions: MobileDeviceAction[];
};
it('checks the NFC switch without asking for an input and writes only after a manual click', async () => {
  run
    .mockResolvedValueOnce(completed({ enabled: false }))
    .mockResolvedValueOnce(completed({ enabled: true }))
    .mockResolvedValueOnce(completed({ kind: 'text', bytes: 28, replaced: true, verified: true }))
    .mockResolvedValue(completed({ enabled: true }));
  mount(true, undefined, true, nfcPlugin);
  await screen.findByText('请先在系统设置中开启 NFC。');
  expect(button('写入标签').disabled).toBe(true);
  fireEvent.click(button('刷新状态'));
  await screen.findByText('已开启');
  expect(screen.queryByRole('textbox')).toBeNull();
  fireEvent.click(button('写入标签'));
  expect(await screen.findByText('28 字节')).toBeTruthy();
  expect(screen.getByText('已写入文字并回读核实。 原有内容已替换。')).toBeTruthy();
  expect(run).toHaveBeenNthCalledWith(3, 'nfcTag.write', {}, expect.any(AbortSignal), target);
  fireEvent(window, new Event('focus'));
  await waitFor(() => expect(run).toHaveBeenCalledTimes(5));
  expect(run.mock.calls.filter(([op]) => op === 'nfcTag.write')).toHaveLength(1);
});
it('rejects unverified NFC data and never silently retriggers a write', async () => {
  run
    .mockResolvedValueOnce(completed({ enabled: true }))
    .mockResolvedValueOnce(
      completed({
        kind: 'url',
        text: 'secret',
        bytes: 27,
        verified: true,
        replaced: false
      } as unknown as MobileDeviceResult['data'])
    )
    .mockResolvedValueOnce({ status: 'cancelled' })
    .mockResolvedValue(completed({ enabled: true }));
  mount(true, undefined, true, nfcPlugin);
  fireEvent.click(await screen.findByText('写入标签'));
  await screen.findByText(/避免重复写入/);
  expect(screen.queryByText(/secret/)).toBeNull();
  expect(run).toHaveBeenCalledTimes(2);
  fireEvent.click(button('写入标签'));
  await screen.findByText('操作已取消。');
  expect(run.mock.calls.map(([op]) => op)).toEqual([
    'nfcTag.status',
    'nfcTag.write',
    'nfcTag.write',
    'nfcTag.status'
  ]);
});
it.each([
  ['iPhone', 'photos.read', 'photos', '仅添加', 'add', '仅可添加，无法读取'],
  ['iPhone', 'calendar.read', 'calendar', '仅添加', 'add', '仅可添加，无法读取'],
  ['Android', 'calendar.read', 'calendar', '仅读取', 'read', '仅可读取'],
  ['Android', 'contacts.read', 'contacts', '仅读取', 'read', '仅可读取'],
  ['Android', 'location.read', 'location', '大致位置', 'approximate', '仅可使用大致位置']
] as const)(
  'requests only the selected native permission for %s %s and reads back the grant',
  async (agent, action, permission, label, limitedTo, status) => {
    vi.spyOn(navigator, 'userAgent', 'get').mockReturnValue(agent);
    capabilities.mockResolvedValue({
      actions: [action, 'access.read', 'access.request', 'access.minimum', 'access.select'],
      shared: false
    });
    let supported = false;
    let given = false;
    const approved = { permission, state: 'limited', limitedTo } as const;
    run.mockImplementation(async (op) => {
      if (op === 'access.read')
        return completed({
          access: [
            given
              ? approved
              : {
                  permission,
                  state: 'not-determined',
                  ...(supported ? { canRequestMinimum: true } : {})
                }
          ]
        });
      if (op === 'access.minimum') {
        given = true;
        return completed(approved);
      }
      return { status: 'completed', records: [] };
    });
    const pkg = {
      declaredCapabilities: [{ permissions: [{ resourceType: 'device', action }] }]
    } as unknown as PluginPackage;
    render(
      <QueryClientProvider client={new QueryClient()}>
        <MemoryRouter>
          <MobileDeviceAccess pkg={pkg} />
        </MemoryRouter>
      </QueryClientProvider>
    );
    await screen.findByText('尚未询问');
    expect(screen.queryByRole('button', { name: label })).toBeNull();
    supported = true;
    fireEvent(document, new Event('visibilitychange'));
    const grant = await screen.findByRole('button', { name: label });
    expect(
      screen.getByRole('button', { name: limitedTo === 'approximate' ? '精确位置' : '申请读写' })
    ).toBeTruthy();
    expect(run.mock.calls.some(([op]) => op === 'access.minimum')).toBe(false);
    fireEvent.click(grant);
    await screen.findByText(status);
    expect(run).toHaveBeenCalledWith('access.minimum', { permission });
    expect(run.mock.calls.some(([op]) => op === 'access.request' || op === 'access.select')).toBe(
      false
    );
    expect(screen.queryByRole('button', { name: label })).toBeNull();
    expect(screen.queryByRole('button', { name: '重新选择' })).toBeNull();
    await waitFor(() =>
      expect(
        (screen.getByRole('button', { name: '在系统设置中管理' }) as HTMLButtonElement).disabled
      ).toBe(false)
    );
  }
);
it('keeps photo read access explicit after declining add-only access without retrying', async () => {
  vi.spyOn(navigator, 'userAgent', 'get').mockReturnValue('iPhone');
  capabilities.mockResolvedValue({
    actions: ['photos.read', 'access.read', 'access.request', 'access.minimum'],
    shared: false
  });
  let fresh = true;
  run.mockImplementation(async (op) => {
    if (op === 'access.read')
      return completed({
        access: [
          {
            permission: 'photos',
            state: 'not-determined',
            ...(fresh ? { canRequestMinimum: true } : {})
          }
        ]
      });
    if (op === 'access.minimum') {
      fresh = false;
      throw new Error('未获得所申请的权限。');
    }
    return { status: 'completed', records: [] };
  });
  const pkg = {
    declaredCapabilities: [{ permissions: [{ resourceType: 'device', action: 'photos.read' }] }]
  } as unknown as PluginPackage;
  render(
    <QueryClientProvider client={new QueryClient()}>
      <MemoryRouter>
        <MobileDeviceAccess pkg={pkg} />
      </MemoryRouter>
    </QueryClientProvider>
  );
  fireEvent.click(await screen.findByRole('button', { name: '仅添加' }));
  await screen.findByText('未获得所申请的权限。');
  expect(screen.queryByRole('button', { name: '仅添加' })).toBeNull();
  expect(screen.queryByRole('button', { name: '打开系统设置' })).toBeNull();
  expect(run.mock.calls.some(([op]) => op === 'access.request')).toBe(false);
  fireEvent.click(screen.getByRole('button', { name: '申请读写' }));
  await waitFor(() => expect(run).toHaveBeenCalledWith('access.request', { permission: 'photos' }));
});
it.each([
  ['contacts.read', 'contacts', 'read', '申请写入权限'],
  ['contacts.read', 'contacts', 'write', '申请读取权限'],
  ['calendar.read', 'calendar', 'read', '申请写入权限'],
  ['calendar.read', 'calendar', 'write', '申请读取权限'],
  ['location.read', 'location', 'approximate', '申请精确位置']
] as const)(
  'only extends the displayed Android %s %s %s grant on demand',
  async (action, permission, from, label) => {
    vi.spyOn(navigator, 'userAgent', 'get').mockReturnValue('Android');
    capabilities.mockResolvedValue({
      actions: [action, 'access.read', 'access.request', 'access.minimum', 'access.expand'],
      shared: false
    });
    let offered = false;
    let given = false;
    run.mockImplementation(async (op) => {
      if (op === 'access.read')
        return completed({
          access: [
            given
              ? { permission, state: 'granted' }
              : {
                  permission,
                  state: 'limited',
                  limitedTo: from,
                  ...(offered ? { canExpand: true } : {})
                }
          ]
        });
      if (op === 'access.expand') {
        given = true;
        return completed({ permission, state: 'granted' });
      }
      return { status: 'completed', records: [] };
    });
    const pkg = {
      declaredCapabilities: [{ permissions: [{ resourceType: 'device', action }] }]
    } as unknown as PluginPackage;
    render(
      <QueryClientProvider client={new QueryClient()}>
        <MemoryRouter>
          <MobileDeviceAccess pkg={pkg} />
        </MemoryRouter>
      </QueryClientProvider>
    );
    await screen.findByRole('button', { name: '在系统设置中管理' });
    expect(screen.queryByRole('button', { name: label })).toBeNull();
    offered = true;
    fireEvent(document, new Event('visibilitychange'));
    const grant = await screen.findByRole('button', { name: label });
    expect(screen.getByText('Android 可能直接授予权限，无需再次确认。')).toBeTruthy();
    expect(run.mock.calls.some(([op]) => op === 'access.expand')).toBe(false);
    fireEvent.click(grant);
    await screen.findByText('已允许');
    expect(run).toHaveBeenCalledWith('access.expand', { permission, from });
    expect(run.mock.calls.some(([op]) => op === 'access.request' || op === 'access.minimum')).toBe(
      false
    );
    expect(screen.queryByRole('button', { name: label })).toBeNull();
  }
);
it.each([
  ['iPhone', 'add'],
  ['Android', 'write']
] as const)(
  'does not suggest calendar read access on %s with only write permission',
  async (agent, limitedTo) => {
    vi.spyOn(navigator, 'userAgent', 'get').mockReturnValue(agent);
    capabilities.mockResolvedValue({
      actions: ['calendar.read', 'access.read', 'scope.read', 'access.request', 'calendars.read'],
      shared: false
    });
    run.mockImplementation(async (op) =>
      op === 'access.read'
        ? completed({ access: [{ permission: 'calendar', state: 'limited', limitedTo }] })
        : op === 'scope.read'
          ? completed({ scope: { days: 0 } })
          : { status: 'completed', records: [] }
    );
    const pkg = {
      declaredCapabilities: [{ permissions: [{ resourceType: 'device', action: 'calendar.read' }] }]
    } as unknown as PluginPackage;
    render(
      <QueryClientProvider client={new QueryClient()}>
        <MemoryRouter>
          <MobileDeviceAccess pkg={pkg} />
        </MemoryRouter>
      </QueryClientProvider>
    );
    await screen.findByText(limitedTo === 'add' ? '仅可添加，无法读取' : '仅可写入');
    expect(screen.queryByText('全部日历')).toBeNull();
    expect(screen.queryByText('读取范围')).toBeNull();
    expect(run.mock.calls.some(([op]) => op === 'calendars.read')).toBe(false);
  }
);

it('offers Android USB inspection only to the owner and clears interface data on hide', async () => {
  run.mockResolvedValueOnce(
    completed({
      device: {
        vendorId: 1133,
        productId: 50475,
        deviceClass: 0,
        interfaces: [
          { interfaceClass: 3, subclass: 1, protocol: 1 },
          { interfaceClass: 3, subclass: 1, protocol: 2 }
        ]
      }
    })
  );
  mount(true, undefined, true, { host: 'android-usb', actions: ['usb.read', 'usb.pick'] });
  const pick = await screen.findByText('选择 USB 外设');
  expect(run).not.toHaveBeenCalled();
  fireEvent.click(pick);
  await screen.findByText('50475');
  expect(screen.getByText('3 / 1 / 2')).toBeTruthy();
  expect(run).toHaveBeenCalledExactlyOnceWith('usb.pick', {}, expect.any(AbortSignal), target);
  vi.spyOn(document, 'hidden', 'get').mockReturnValue(true);
  fireEvent(document, new Event('visibilitychange'));
  expect(screen.queryByText('50475')).toBeNull();
});
it.each([false, true])(
  'does not offer USB access with outdated approval or bridge (approved=%s)',
  async (approved) => {
    mount(true, approved ? ['usb.read'] : undefined, approved, {
      host: 'android-usb',
      actions: ['usb.read', 'usb.pick']
    });
    await waitFor(() => expect(capabilities).toHaveBeenCalled());
    expect(screen.queryByText('选择 USB 外设')).toBeNull();
    expect(run).not.toHaveBeenCalled();
  }
);
it('shows multiple batteries in discovery order without inferring positions', async () => {
  const status = { enabled: true, connectGranted: true, scanGranted: false };
  run
    .mockResolvedValueOnce(completed(status))
    .mockResolvedValueOnce(completed({ name: 'Sensor', levels: [82, 0] }))
    .mockResolvedValue(completed(status));
  mount(true, undefined, true, {
    host: 'android-bluetooth-le',
    actions: ['ble.status', 'ble.battery']
  });
  fireEvent.click(await screen.findByText('选择已配对设备'));
  await screen.findByText('Sensor');
  expect(screen.getByText('电池 1').parentElement?.textContent).toContain('82%');
  expect(screen.getByText('电池 2').parentElement?.textContent).toContain('0%');
});

it('retires a pending settings request with its Cordis projection and never replays it on activation', async () => {
  let release!: (value: MobileDeviceResult) => void;
  run.mockImplementationOnce(
    () =>
      new Promise((resolve) => {
        release = resolve;
      })
  );
  const { runtime } = mount(false, undefined, true, health(false));
  fireEvent.click(await screen.findByRole('button', { name: '查看汇总' }));
  await waitFor(() => expect(run).toHaveBeenCalledOnce());
  await act(() => runtime.reconcile({ bindings: [] }));
  expect(run.mock.calls[0]![2]?.aborted).toBe(true);
  expect(screen.queryByRole('button', { name: '查看汇总' })).toBeNull();
  const { key: pluginKey, version } = systemUI['ios-health']!;
  await act(async () => {
    release(completed({ unit: 'steps', value: 73 }));
    await runtime.reconcile({
      bindings: [{ pluginKey, version, active: true, generation: 'test-2' }]
    });
  });
  await screen.findByRole('button', { name: '查看汇总' });
  expect(screen.queryByText('73 步')).toBeNull();
  expect(run).toHaveBeenCalledOnce();
});

it('rejects a foreign device action even if it is currently unavailable on the host', async () => {
  mount(true, ['assistant.status'], true, {
    host: 'android-assistant',
    actions: ['assistant.status', 'ble.battery']
  });
  await waitFor(() => expect(capabilities).toHaveBeenCalledOnce());
  expect(screen.queryByText('默认数字助理')).toBeNull();
  expect(run).not.toHaveBeenCalled();
});
