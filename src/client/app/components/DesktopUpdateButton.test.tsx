import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import { ClientUpdateProvider } from './ClientUpdates';
import { DesktopUpdateButton } from './DesktopUpdateButton';
import type { DesktopUpdateState } from '../../shared/host/hostBridge';

afterEach(() => {
  vi.unstubAllGlobals();
  localStorage.removeItem('keeco.update.skipped.desktop');
});
function setup(phase: DesktopUpdateState['phase'] = 'available') {
  let state: DesktopUpdateState = {
    phase,
    currentVersion: '0.1.0-beta.2',
    version: phase === 'idle' ? null : '0.1.0-beta.3',
    percent: 0,
    error: null,
    retry: null
  };
  let listener: ((next: DesktopUpdateState) => void) | undefined;
  const off = vi.fn();
  const bridge = {
    version: 1,
    getStatus: vi.fn(),
    onStatus: vi.fn(),
    getUpdate: vi.fn(async () => state),
    onUpdate: (callback: typeof listener) => {
      listener = callback;
      return off;
    },
    checkUpdate: vi.fn(async () => state),
    downloadUpdate: vi.fn(async () => ({ ...state, phase: 'downloading' })),
    installUpdate: vi.fn(async () => ({ ...state, phase: 'installing' }))
  };
  vi.stubGlobal('keecoHost', bridge);
  return {
    bridge,
    off,
    emit: (patch: Partial<DesktopUpdateState>) =>
      act(() => {
        state = { ...state, ...patch };
        listener?.(state);
      })
  };
}

it('renders nothing on Web or when up to date', async () => {
  vi.stubGlobal('keecoHost', undefined);
  const web = render(<DesktopUpdateButton />);
  expect(web.container.textContent).toBe('');
  web.unmount();
  const { bridge } = setup('idle');
  const current = render(<DesktopUpdateButton />);
  await waitFor(() => expect(bridge.getUpdate).toHaveBeenCalled());
  expect(current.container.textContent).toBe('');
});

it('downloads on click, shows progress, then installs only on another click', async () => {
  const { bridge, emit, off } = setup();
  const view = render(<DesktopUpdateButton />);
  fireEvent.click(await screen.findByRole('button', { name: '下载更新' }));
  await waitFor(() => expect(bridge.downloadUpdate).toHaveBeenCalledTimes(1));
  emit({ phase: 'downloading', percent: 37.8 });
  expect((screen.getByRole('button', { name: '下载中 37%' }) as HTMLButtonElement).disabled).toBe(
    true
  );
  emit({ phase: 'downloaded', percent: 100 });
  expect(bridge.installUpdate).not.toHaveBeenCalled();
  fireEvent.click(screen.getByRole('button', { name: '重启更新' }));
  await waitFor(() => expect(bridge.installUpdate).toHaveBeenCalledTimes(1));
  expect(await screen.findByRole('button', { name: '正在重启…' })).toBeTruthy();
  view.unmount();
  expect(off).toHaveBeenCalledTimes(1);
});

it('retries failed downloads and keeps an accessible label in the collapsed sidebar', async () => {
  const { bridge, emit } = setup();
  render(<DesktopUpdateButton collapsed />);
  await screen.findByRole('button', { name: '下载更新' });
  emit({ phase: 'error', retry: 'download', error: 'update_download_failed' });
  fireEvent.click(screen.getByRole('button', { name: '重试下载' }));
  await waitFor(() => expect(bridge.downloadUpdate).toHaveBeenCalledTimes(1));
});

it('hides background check failures while allowing manual checks from details', async () => {
  const { emit } = setup('idle');
  const view = render(<DesktopUpdateButton />);
  await waitFor(() => expect(screen.queryByRole('button')).toBeNull());
  emit({ phase: 'error', retry: 'check', error: 'update_check_failed' });
  expect(view.container.textContent).toBe('');
  view.rerender(<DesktopUpdateButton details />);
  expect(screen.getByRole('button', { name: '检查更新' })).toBeTruthy();
  expect(screen.getByRole('alert').textContent).toContain('检查更新失败');
});

it('keeps Apple-managed installations out of the DMG download and install flow', async () => {
  const { emit, bridge } = setup('idle');
  const view = render(<DesktopUpdateButton details />);
  await screen.findByRole('button', { name: '检查更新' });
  emit({ phase: 'disabled', error: 'update_managed_by_apple', version: null });
  expect(screen.queryByRole('button')).toBeNull();
  expect(screen.getByRole('status').textContent).toContain('TestFlight');
  view.rerender(<DesktopUpdateButton />);
  expect(view.container.textContent).toBe('');
  expect(bridge.downloadUpdate).not.toHaveBeenCalled();
  expect(bridge.installUpdate).not.toHaveBeenCalled();
});

it('opens the Apple channel from a store build with an available update', async () => {
  const { emit, bridge } = setup();
  render(<DesktopUpdateButton details />);
  await screen.findByRole('button', { name: '下载更新' });
  emit({ mode: 'store', store: 'TestFlight' });
  fireEvent.click(screen.getByRole('button', { name: '前往 TestFlight 更新' }));
  await waitFor(() => expect(bridge.downloadUpdate).toHaveBeenCalledOnce());
  expect(bridge.installUpdate).not.toHaveBeenCalled();
});

it('explains older installed hosts without throwing or pretending to check', () => {
  vi.stubGlobal('keecoHost', { version: 1, getStatus: vi.fn(), onStatus: vi.fn() });
  render(<DesktopUpdateButton details />);
  expect(screen.getByText('此版本不支持应用内更新，请下载新版安装包。')).toBeTruthy();
});

it('shows manual installer updates in the sidebar without offering restart installation', async () => {
  const { bridge, emit } = setup();
  render(<DesktopUpdateButton details />);
  await screen.findByRole('button', { name: '下载更新' });
  emit({ mode: 'manual' });
  expect(screen.getByText('下载后打开安装包完成更新。')).toBeTruthy();
  fireEvent.click(screen.getByRole('button', { name: '下载更新' }));
  await waitFor(() => expect(bridge.downloadUpdate).toHaveBeenCalledOnce());
  expect(bridge.installUpdate).not.toHaveBeenCalled();
  expect(screen.queryByRole('button', { name: '重启更新' })).toBeNull();
});

it('shares one download between the rail and settings, hiding only a skipped release', async () => {
  const { bridge, emit } = setup();
  render(
    <ClientUpdateProvider>
      <DesktopUpdateButton collapsed />
      <DesktopUpdateButton details />
    </ClientUpdateProvider>
  );
  fireEvent.click(await screen.findByRole('button', { name: '跳过此版本' }));
  expect(screen.getAllByRole('button', { name: '下载更新' })).toHaveLength(1);
  expect(screen.getByRole('button', { name: '恢复提醒' })).toBeTruthy();
  emit({ version: '0.1.0-beta.4' });
  expect(screen.getAllByRole('button', { name: '下载更新' })).toHaveLength(2);
  emit({ phase: 'downloading', percent: 99.8 });
  expect(screen.getByText('99%')).toBeTruthy();
  emit({ phase: 'downloaded', percent: 100 });
  expect(screen.getAllByRole('button', { name: '重启更新' })).toHaveLength(2);
  expect(bridge.getUpdate).toHaveBeenCalledOnce();
  expect(bridge.installUpdate).not.toHaveBeenCalled();
});

it('offers to reveal a saved manual package without offering restart', async () => {
  const { emit } = setup();
  render(<DesktopUpdateButton collapsed />);
  await screen.findByRole('button', { name: '下载更新' });
  emit({ mode: 'manual', percent: 100 });
  expect(screen.getByRole('button', { name: '查看安装包' })).toBeTruthy();
  expect(screen.queryByRole('button', { name: '重启更新' })).toBeNull();
});
