import { readFileSync } from 'node:fs';
import { runInNewContext } from 'node:vm';
import type { MenuItemConstructorOptions } from 'electron';
import { describe, expect, it, vi } from 'vitest';
import { applicationMenu, MENU_DESTINATIONS } from '../apps/desktop/src/application-menu.js';
import { HOST_IPC } from '../apps/desktop/src/protocol.js';

function flatten(items: MenuItemConstructorOptions[]): MenuItemConstructorOptions[] {
  return items.flatMap((item) => [
    item,
    ...(Array.isArray(item.submenu) ? flatten(item.submenu) : [])
  ]);
}

describe('desktop application menu', () => {
  it.each(['darwin', 'win32', 'linux'])(
    'keeps native edit/window actions and routes on %s',
    (platform) => {
      const navigate = vi.fn();
      const quit = vi.fn();
      const checkUpdate = vi.fn();
      const openBrowser = vi.fn();
      const menu = applicationMenu({
        platform,
        packaged: true,
        navigate,
        quit,
        show: vi.fn(),
        openBrowser,
        checkUpdate
      });
      const items = flatten(menu);
      items
        .find((item) => item.id === 'browser-open')!
        .click?.({} as never, {} as never, {} as never);
      expect(openBrowser).toHaveBeenCalledOnce();
      expect(
        items.some((item) => ['browser-authorize', 'browser-revoke'].includes(item.id ?? ''))
      ).toBe(false);
      items
        .find((item) => item.id === 'check-update')!
        .click?.({} as never, {} as never, {} as never);
      expect(checkUpdate).toHaveBeenCalledOnce();
      expect(menu.map((item) => item.label)).toEqual(['KeeCo', '编辑', '前往', '视图', '窗口']);
      for (const { path } of MENU_DESTINATIONS) {
        const item = items.find((item) => item.id === `navigate:${path}`)!;
        expect(item.enabled).toBe(false); // enabled only after the renderer subscribes
        item.click?.({} as never, {} as never, {} as never);
        expect(navigate).toHaveBeenLastCalledWith(path);
      }
      expect(items.map((item) => item.role)).toEqual(
        expect.arrayContaining([
          'undo',
          'redo',
          'cut',
          'copy',
          'paste',
          'selectAll',
          'minimize',
          'close',
          'togglefullscreen'
        ])
      );
      expect(items.some((item) => item.role === 'reload' || item.role === 'toggleDevTools')).toBe(
        false
      );
      items
        .find((item) => item.label === '退出 KeeCo')!
        .click?.({} as never, {} as never, {} as never);
      expect(quit).toHaveBeenCalledOnce();
      expect(items.find((item) => item.label === '设置…')?.accelerator).toBe('CmdOrCtrl+,');
    }
  );

  it('exposes development tools only in the development menu', () => {
    const menu = applicationMenu({
      platform: 'darwin',
      packaged: false,
      navigate: vi.fn(),
      quit: vi.fn(),
      show: vi.fn(),
      openBrowser: vi.fn(),
      checkUpdate: vi.fn()
    });
    expect(flatten(menu).map((item) => item.role)).toContain('toggleDevTools');
  });

  it('subscribes before enabling navigation and removes the listener on cleanup', () => {
    const callbacks = new Map<string, (event: unknown, value: unknown) => void>();
    const send = vi.fn();
    let api: { onNavigate: (listener: (path: string) => void) => () => void } | undefined;
    runInNewContext(readFileSync('apps/desktop/src/preload.cjs', 'utf8'), {
      process: { argv: [], isMainFrame: true },
      location: new URL('http://127.0.0.1:43210/'),
      require: () => ({
        contextBridge: {
          exposeInMainWorld: (_name: string, value: typeof api) => {
            api = value;
          }
        },
        ipcRenderer: {
          on: (channel: string, listener: (event: unknown, value: unknown) => void) => {
            callbacks.set(channel, listener);
          },
          send: (channel: string, ready: boolean) => {
            if (ready) expect(callbacks.has(HOST_IPC.navigate)).toBe(true);
            send(channel, ready);
          },
          removeListener: (channel: string) => callbacks.delete(channel)
        }
      })
    });
    const navigate = vi.fn();
    const unsubscribe = api!.onNavigate(navigate);
    callbacks.get(HOST_IPC.navigate)?.({ sender: 'must not reach renderer' }, '/files');
    expect(navigate).toHaveBeenCalledExactlyOnceWith('/files');
    expect(send).toHaveBeenLastCalledWith(HOST_IPC.menuReady, true);
    unsubscribe();
    expect(callbacks.has(HOST_IPC.navigate)).toBe(false);
    expect(send).toHaveBeenLastCalledWith(HOST_IPC.menuReady, false);
  });

  it.each([
    ['data:text/html,KeeCo', true],
    ['http://127.0.0.1:43210/', false],
    ['https://example.com/', true]
  ])('keeps the host bridge out of %s (main frame: %s)', (url, isMainFrame) => {
    const exposeInMainWorld = vi.fn();
    runInNewContext(readFileSync('apps/desktop/src/preload.cjs', 'utf8'), {
      process: { isMainFrame },
      addEventListener: vi.fn(),
      location: new URL(url),
      require: () => ({ contextBridge: { exposeInMainWorld }, ipcRenderer: {} })
    });
    expect(exposeInMainWorld).not.toHaveBeenCalled();
  });
});

it('switches every native destination and command while retaining routes and accelerators', () => {
  const navigate = vi.fn();
  const options = {
    platform: 'darwin',
    packaged: true,
    navigate,
    quit: vi.fn(),
    show: vi.fn(),
    openBrowser: vi.fn(),
    checkUpdate: vi.fn()
  };
  const english = flatten(applicationMenu({ ...options, language: 'en-US' }));
  expect(english.find((item) => item.id === 'check-update')?.label).toBe('Check for Updates…');
  expect(english.find((item) => item.id === 'navigate:/market')?.label).toBe('Store');
  expect(english.find((item) => item.role === 'copy')?.accelerator).toBeUndefined();
  expect(
    english.find((item) => item.id === 'navigate:/settings?section=appearance')?.accelerator
  ).toBe('CmdOrCtrl+,');
  expect(
    english.filter((item) => item.label).some((item) => /\p{Script=Han}/u.test(item.label!))
  ).toBe(false);
  expect(
    flatten(applicationMenu({ ...options, language: 'zh-CN' })).find(
      (item) => item.id === 'navigate:/market'
    )?.label
  ).toBe('应用商店');
});
