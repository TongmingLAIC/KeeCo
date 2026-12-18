import { EventEmitter } from 'node:events';
import { readFileSync } from 'node:fs';
import { runInNewContext } from 'node:vm';
import type { BrowserWindow } from 'electron';
import { afterEach, expect, it, vi } from 'vitest';
import { HOST_IPC, type DesktopHostBridge } from '../apps/desktop/src/protocol.js';
import { startupPageUrl } from '../apps/desktop/src/startup-page.js';
import { startStartupPoster } from '../apps/desktop/src/startup-poster.js';
import { readStartupPromotion } from '../apps/desktop/src/startup-promotion.js';
import { deferred } from './helpers/resource-deferred.js';

const { construct, openExternal } = vi.hoisted(() => ({
  construct: vi.fn(),
  openExternal: vi.fn()
}));
vi.mock('electron', () => ({
  WebContentsView: construct,
  nativeTheme: { shouldUseDarkColors: false },
  shell: { openExternal }
}));
afterEach(() => {
  vi.useRealTimers();
  vi.clearAllMocks();
});

it('selects one product id per launch and caps packaged impressions to one per day', async () => {
  const shown = { id: 'compute', shownAt: 1000 };
  const tomorrow = shown.shownAt + 86_400_000;
  expect((await readStartupPromotion('public', 'darwin', undefined))?.id).toBe('klein');
  expect((await readStartupPromotion('public', 'win32', undefined))?.id).toBe('compute');
  expect(await readStartupPromotion('public', 'win32', shown, { now: tomorrow - 1 })).toBeNull();
  expect((await readStartupPromotion('public', 'win32', shown, { now: tomorrow }))?.id).toBe(
    'zhiyu'
  );
  expect(
    (await readStartupPromotion('public', 'win32', shown, { now: 1001, preview: true }))?.id
  ).toBe('zhiyu');
});

it('keeps the initial document brand-only and accepts a boolean theme preference', async () => {
  const url = startupPageUrl('zh-CN', { logo: 'test', controls: '', recoveryStyles: '' }, 'body{}');
  const html = decodeURIComponent(url.slice(url.indexOf(',') + 1));
  expect(html).toContain('keeco-startup-mark');
  expect(html).not.toContain('keeco-promo');
  const invoke = vi.fn(async () => {});
  const exposeInMainWorld = vi.fn();
  runInNewContext(readFileSync('apps/desktop/src/preload.cjs', 'utf8'), {
    process: { isMainFrame: true },
    location: new URL('http://127.0.0.1:43210/'),
    require: () => ({ contextBridge: { exposeInMainWorld }, ipcRenderer: { invoke } })
  });
  const bridge: DesktopHostBridge = exposeInMainWorld.mock.calls[0]![1];
  await bridge.setStartupDark!(true);
  await expect(bridge.setStartupDark!('true' as unknown as boolean)).rejects.toThrow();
  expect(invoke.mock.calls).toEqual([[HOST_IPC.setStartupDark, true]]);
});

function launch(eligible = true) {
  const window = Object.assign(new EventEmitter(), {
    isVisible: () => true,
    isFocused: () => true,
    isDestroyed: () => false,
    isMinimized: () => false,
    getContentBounds: () => ({ width: 1280, height: 860 }),
    webContents: Object.assign(new EventEmitter(), { focus: vi.fn(), isDestroyed: () => false }),
    contentView: { addChildView: vi.fn(), removeChildView: vi.fn() }
  });
  const choice = deferred<string>();
  const mounted = deferred<string>();
  const closed = deferred<void>();
  const contents = Object.assign(new EventEmitter(), {
    loadURL: vi.fn(async (_url: string) => {}),
    setWindowOpenHandler: vi.fn(),
    executeJavaScript: vi.fn().mockResolvedValueOnce(eligible).mockReturnValueOnce(choice.promise),
    focus: vi.fn(),
    isDestroyed: () => false,
    close: vi.fn(closed.resolve)
  });
  const view = { setBounds: vi.fn(), webContents: contents };
  construct.mockImplementation(function () {
    return view;
  });
  const shown = vi.fn(mounted.resolve);
  const cancel = startStartupPoster(
    window as unknown as BrowserWindow,
    'public',
    'darwin',
    undefined,
    false,
    shown
  );
  return { window, contents, choice, cancel, shown, view, mounted, closed };
}

it('covers the same window for five seconds while the workspace navigates underneath', async () => {
  vi.useFakeTimers();
  const { window, contents, cancel, mounted, view } = launch();
  expect(await mounted.promise).toBe('klein');
  const html = decodeURIComponent(contents.loadURL.mock.calls[0]![0].split(',')[1]!);
  expect(html).toContain("default-src 'none'");
  expect(html).toContain('data:image/webp;base64,');
  expect(window.contentView.addChildView).toHaveBeenCalledWith(view);
  window.webContents.emit('did-navigate');
  vi.advanceTimersByTime(4999);
  expect(contents.close).not.toHaveBeenCalled();
  vi.advanceTimersByTime(1);
  expect(contents.close).toHaveBeenCalledOnce();
  cancel();
  expect(window.contentView.removeChildView).toHaveBeenCalledWith(view);
  expect(contents.close).toHaveBeenCalledOnce();
  expect(window.webContents.focus).toHaveBeenCalledOnce();
  expect(window.listenerCount('resize')).toBe(0);
});

it.each(['dismiss', 'more'])(
  'closes immediately on %s and only opens the selected product',
  async (action) => {
    const { mounted, choice, closed } = launch();
    await mounted.promise;
    choice.resolve(action);
    await closed.promise;
    if (action === 'more')
      expect(openExternal).toHaveBeenCalledWith('https://linkee.ac.cn/tools/klein');
    else expect(openExternal).not.toHaveBeenCalled();
  }
);

it('does not count or mount a rejected poster', async () => {
  const { window, closed, shown } = launch(false);
  await closed.promise;
  expect(window.contentView.addChildView).not.toHaveBeenCalled();
  expect(shown).not.toHaveBeenCalled();
});

it('drops a pending link and releases the view when the main window hides', async () => {
  const { window, mounted, choice, contents } = launch();
  await mounted.promise;
  window.emit('hide');
  choice.resolve('more');
  await choice.promise;
  expect(contents.close).toHaveBeenCalledOnce();
  expect(openExternal).not.toHaveBeenCalled();
});
