import { Context } from '@keeco/cordis';
import type { MobileNativeRequestEnvelope } from '@keeco/contracts/mobile-native-bridge';
import { PluginSurface } from '@keeco/components/advanced/PluginSurface';
import { UISurfaceProvider, UISurfaceRegistry } from '@keeco/shared/pluginUI/index';
import { withPluginDeactivation } from '@keeco/shared/pluginUI/deactivation';
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import { createComputerUIPlugin } from './index';

const user = vi.hoisted(() => ({ kind: 'local-owner', ownerId: 'owner', deviceId: 'device' }));
vi.mock('@keeco/shared/auth', () => ({ useAuth: () => ({ user }) }));

const status = (readQueries: boolean) => ({
  state: readQueries ? 'ready' : 'disconnected',
  readQueries,
  incarnation: '1',
  stopConfirmed: false
});
const system = { kind: 'system-info', sdk: 36, release: '16', securityPatch: '2026-10-01' };
const installationId = '01900000-0000-7000-8000-000000000009';
const dispose: (() => Promise<unknown>)[] = [];
afterEach(async () => {
  cleanup();
  for (const stop of dispose.splice(0)) await stop();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  user.kind = 'local-owner';
});

async function mount(...responses: unknown[]) {
  const request = vi.fn(async ({ key, protocol }: MobileNativeRequestEnvelope) => ({
    kind: 'result',
    key,
    protocol,
    result: await responses.shift()
  }));
  const cancel = vi.fn();
  vi.stubGlobal('__keecoNativeBridge', { request, cancel });
  vi.spyOn(navigator, 'userAgent', 'get').mockReturnValue('Android');
  const root = new Context();
  const registry = new UISurfaceRegistry(root);
  const plugin = root.plugin(createComputerUIPlugin());
  dispose.push(() => plugin.dispose());
  await plugin;
  render(
    <UISurfaceProvider value={registry}>
      <PluginSurface
        slot="plugin.launch"
        pluginPackage="@keeco/plugins/computer"
        installationId={installationId}
      />
    </UISurfaceProvider>
  );
  return { request, cancel, plugin };
}

it('starts with status alone, requires a human connection and clears system data on disconnect', async () => {
  const { request } = await mount(status(false), status(true), system, status(false));
  const connect = await screen.findByRole('button', { name: '连接 Shizuku' });
  expect(screen.getByText(/每次更改都要在手机上确认/)).toBeTruthy();
  expect(request.mock.calls.map(([call]) => call.operation)).toEqual(['device.execution.status']);
  expect(screen.queryByText('查看系统信息')).toBeNull();
  fireEvent.click(connect);
  fireEvent.click(await screen.findByText('查看系统信息'));
  expect(await screen.findByText(system.securityPatch)).toBeTruthy();
  fireEvent.click(screen.getByText('断开连接'));
  await screen.findByText('尚未连接 Shizuku');
  expect(screen.queryByText(system.securityPatch)).toBeNull();
  expect(request.mock.calls.map(([{ operation, payload }]) => [operation, payload])).toEqual([
    ['device.execution.status', {}],
    ['device.execution.permission.request', {}],
    ['device.execution.query', { kind: 'system-info' }],
    ['device.execution.disconnect', {}]
  ]);
});

it('bounds package queries, shows versions and discards responses for other packages', async () => {
  const packages = [
    {
      packageName: 'org.example.a',
      found: true,
      enabled: true,
      versionName: '1.2',
      versionCode: '12'
    },
    { packageName: 'org.example.b', found: false }
  ];
  const { request } = await mount(
    status(true),
    { kind: 'package-info', packages },
    { kind: 'package-info', packages: [...packages].reverse() },
    status(true)
  );
  const input = await screen.findByLabelText('应用包名');
  const submit = screen.getByRole('button', { name: '查询指定应用' }) as HTMLButtonElement;
  for (const invalid of [
    'org.example.a org.example.a',
    'org.example.test;id',
    Array.from({ length: 17 }, (_, i) => 'org.example.p' + i).join('\n')
  ]) {
    fireEvent.change(input, { target: { value: invalid } });
    expect(submit.disabled).toBe(true);
    expect(input.getAttribute('aria-describedby')).toBe(screen.getByRole('alert').id);
  }
  expect(request).toHaveBeenCalledOnce();
  fireEvent.change(input, { target: { value: 'org.example.a\norg.example.b' } });
  fireEvent.click(submit);
  await screen.findByText('1.2');
  expect(screen.getByText('未找到此应用')).toBeTruthy();
  expect(request.mock.calls[1]![0].payload).toEqual({
    kind: 'package-info',
    packages: ['org.example.a', 'org.example.b']
  });
  fireEvent.click(submit);
  await screen.findByText(/无法查询设备/);
  expect(screen.queryByText('1.2')).toBeNull();
  fireEvent.click(screen.getByText('刷新状态'));
  await screen.findByText('已连接 Shizuku');
});

it('retires pending queries with the original installation', async () => {
  let finish!: (data: unknown) => void;
  const response = new Promise((resolve) => {
    finish = resolve;
  });
  const { cancel } = await mount(status(true), response);
  fireEvent.click(await screen.findByText('查看系统信息'));
  await act(async () => {
    await withPluginDeactivation({ installationId }, async () => {});
    finish(system);
  });
  expect(cancel).toHaveBeenCalledOnce();
  expect(screen.queryByText(system.securityPatch)).toBeNull();
  expect(screen.queryByText('查看系统信息')).toBeNull();
});
