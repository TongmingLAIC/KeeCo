import type {
  MobileNativeRequestEnvelope,
  MobileUpdateState
} from '@keeco/contracts/mobile-native-bridge';
import { act, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import {
  MobileAppUpdateProvider,
  TabletAppUpdate,
  useMobileUpdateAvailable
} from './MobileAppUpdate';

afterEach(() => {
  localStorage.removeItem('keeco.update.skipped.mobile');
  vi.restoreAllMocks();
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

function nativeUpdates(
  steps: Partial<MobileUpdateState>[],
  platform: MobileUpdateState['platform'] = 'android',
  channel: MobileUpdateState['channel'] = 'stable'
) {
  const actions: unknown[] = [];
  vi.stubGlobal('__keecoNativeBridge', {
    request: async ({ operation, key, protocol, payload }: MobileNativeRequestEnvelope) => {
      const envelope = { kind: 'result', key, protocol };
      if (operation === 'host.describe') {
        return {
          ...envelope,
          result: { protocol, capabilities: { verified_mobile_runtime: true } }
        };
      }
      if (operation !== 'app.update') throw new Error(operation);
      actions.push(payload?.['action']);
      const data = {
        platform,
        channel,
        currentVersion: '0.6.1',
        currentBuild: 61,
        ...steps.shift()
      };
      return { ...envelope, result: { data } };
    }
  });
  return actions;
}

async function renderUpdate(...args: Parameters<typeof nativeUpdates>) {
  const actions = nativeUpdates(...args);
  await act(async () => {
    render(
      <MobileAppUpdateProvider>
        <TabletAppUpdate />
      </MobileAppUpdateProvider>
    );
  });
  return actions;
}

async function click(name: string) {
  await act(async () => {
    fireEvent.click(screen.getByRole('button', { name }));
  });
}

function SettingsBadge() {
  return useMobileUpdateAvailable() ? <span>有新版本</span> : null;
}

it('checks at startup without opening settings and shares results across foreground and manual checks', async () => {
  vi.useFakeTimers();
  const actions = nativeUpdates([
    { phase: 'idle' },
    { phase: 'checking' },
    { phase: 'current' },
    { phase: 'current' },
    { phase: 'current' },
    { phase: 'checking' },
    { phase: 'available', version: '0.6.2', build: 62 },
    { phase: 'checking' },
    { phase: 'current' }
  ]);
  const app = (settings: boolean) => (
    <MobileAppUpdateProvider>
      <SettingsBadge />
      {settings && <TabletAppUpdate />}
    </MobileAppUpdateProvider>
  );
  const view = await act(async () => render(app(false)));
  await act(() => vi.advanceTimersByTimeAsync(1000));
  expect(actions).toEqual(['status', 'check', 'status']);
  await act(async () => {
    fireEvent(document, new Event('visibilitychange'));
  });
  expect(actions.at(-1)).toBe('status');
  const hidden = vi.spyOn(document, 'hidden', 'get').mockReturnValue(true);
  fireEvent(document, new Event('visibilitychange'));
  await act(() => vi.advanceTimersByTimeAsync(6 * 60 * 60 * 1000));
  expect(actions).toEqual(['status', 'check', 'status', 'status']);
  hidden.mockReturnValue(false);
  await act(async () => {
    fireEvent(document, new Event('visibilitychange'));
  });
  await act(() => vi.advanceTimersByTimeAsync(1000));
  expect(actions.slice(-3)).toEqual(['status', 'check', 'status']);
  expect(screen.getByText('有新版本')).toBeTruthy();
  view.rerender(app(true));
  expect(screen.getByText('新版本 0.6.2 (62)')).toBeTruthy();
  await click('重新检查');
  await act(() => vi.advanceTimersByTimeAsync(1000));
  expect(actions.filter((action) => action === 'check')).toHaveLength(3);
  expect(screen.queryByText('有新版本')).toBeNull();
});

it('polls Android progress and waits for a second install click after granting permission', async () => {
  vi.useFakeTimers();
  const actions = await renderUpdate([
    { phase: 'idle' },
    { phase: 'checking' },
    { phase: 'available', version: '0.6.2', build: 62 },
    { phase: 'downloading', percent: 37 },
    { phase: 'downloaded' },
    { phase: 'permission' },
    { phase: 'downloaded' },
    { phase: 'opened' }
  ]);
  expect(actions).toEqual(['status', 'check']);
  await act(() => vi.advanceTimersByTimeAsync(1000));
  expect(screen.getByText('新版本 0.6.2 (62)')).toBeTruthy();
  await click('下载更新');
  expect(screen.queryByRole('button', { name: '跳过此版本' })).toBeNull();
  expect(screen.getByRole('button', { name: '下载中 37%' }).hasAttribute('disabled')).toBe(true);
  await act(() => vi.advanceTimersByTimeAsync(1000));
  expect(actions).toEqual(['status', 'check', 'status', 'download', 'status']);
  await click('安装更新');
  expect(screen.getByRole('status').textContent).toContain('请允许 KeeCo 安装应用');
  await act(() => vi.advanceTimersByTimeAsync(6 * 60 * 60 * 1000));
  await act(async () => {
    fireEvent(document, new Event('visibilitychange'));
  });
  expect(actions.slice(-2)).toEqual(['install', 'status']);
  await click('安装更新');
  expect(screen.getByRole('status').textContent).toContain('请在系统安装程序中确认更新');
  expect(actions.at(-1)).toBe('install');
});

it('keeps a skipped iOS build available, restores reminders and announces the next build', async () => {
  vi.useFakeTimers();
  const release = { phase: 'available', version: '0.6.1', build: 62 } as const;
  const actions = nativeUpdates(
    [release, release, release, { phase: 'checking' }, { ...release, build: 63 }],
    'ios',
    'beta'
  );
  const app = (
    <MobileAppUpdateProvider>
      <SettingsBadge />
      <TabletAppUpdate />
    </MobileAppUpdateProvider>
  );
  const view = await act(async () => render(app));
  await click('跳过此版本');
  expect(screen.queryByText('有新版本')).toBeNull();
  view.unmount();
  await act(async () => render(app));
  expect(screen.queryByText('有新版本')).toBeNull();
  expect(screen.getByText('新版本 0.6.1 (62)')).toBeTruthy();
  expect(screen.getByRole('button', { name: '前往 TestFlight 更新' })).toBeTruthy();
  await click('恢复提醒');
  expect(screen.getByText('有新版本')).toBeTruthy();
  await click('跳过此版本');
  await act(() => vi.advanceTimersByTimeAsync(6 * 60 * 60 * 1000));
  await act(async () => {
    fireEvent(document, new Event('visibilitychange'));
  });
  await act(() => vi.advanceTimersByTimeAsync(1000));
  expect(screen.getByText('有新版本')).toBeTruthy();
  expect(screen.getByText('新版本 0.6.1 (63)')).toBeTruthy();
  expect(actions).toEqual(['status', 'status', 'status', 'check', 'status']);
});

it.each([
  ['beta', 'TestFlight'],
  ['stable', 'App Store']
] as const)('opens the %s iOS channel through the native host', async (channel, store) => {
  const actions = await renderUpdate(
    [
      { phase: 'available', currentBuild: '61.2', version: '0.6.1', build: '61.10' },
      { phase: 'opened' }
    ],
    'ios',
    channel
  );
  expect(screen.getByText(/61\.10/)).toBeTruthy();
  await click(`前往 ${store} 更新`);
  expect(actions).toEqual(['status', 'install']);
  expect(screen.getByRole('status').textContent).toContain(store);
});

it('retries the failed Android step without downloading a verified package again', async () => {
  const actions = await renderUpdate([
    { phase: 'error', error: 'download' },
    { phase: 'downloaded' },
    { phase: 'error', error: 'install' },
    { phase: 'opened' }
  ]);
  expect(screen.getByRole('alert').textContent).toContain('重新下载');
  await click('下载更新');
  await click('安装更新');
  expect(screen.getByRole('alert').textContent).toContain('无法打开');
  await click('安装更新');
  expect(screen.queryByRole('alert')).toBeNull();
  expect(actions).toEqual(['status', 'download', 'install', 'install']);
});
