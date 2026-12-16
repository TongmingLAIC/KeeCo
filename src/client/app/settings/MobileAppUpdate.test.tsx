import type {
  MobileNativeRequestEnvelope,
  MobileUpdateState
} from '@keeco/contracts/mobile-native-bridge';
import { act, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import { TabletAppUpdate } from './MobileAppUpdate';

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

async function renderUpdate(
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
  await act(async () => {
    render(<TabletAppUpdate />);
  });
  return actions;
}

async function click(name: string) {
  await act(async () => {
    fireEvent.click(screen.getByRole('button', { name }));
  });
}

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
  expect(screen.getByRole('button', { name: '下载中 37%' }).hasAttribute('disabled')).toBe(true);
  await act(() => vi.advanceTimersByTimeAsync(1000));
  expect(actions).toEqual(['status', 'check', 'status', 'download', 'status']);
  await click('安装更新');
  expect(screen.getByRole('status').textContent).toContain('请允许 KeeCo 安装应用');
  await act(async () => {
    fireEvent(document, new Event('visibilitychange'));
  });
  expect(actions.slice(-2)).toEqual(['install', 'status']);
  await click('安装更新');
  expect(screen.getByRole('status').textContent).toContain('请在系统安装程序中确认更新');
  expect(actions.at(-1)).toBe('install');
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
