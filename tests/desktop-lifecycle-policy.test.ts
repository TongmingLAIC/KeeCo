import { EventEmitter } from 'node:events';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it, vi } from 'vitest';
import {
  bindPowerPauseHandlers,
  computeWindowActivity,
  PowerPauseController,
  WindowActivityTracker
} from '../apps/desktop/src/desktop-lifecycle-policy.js';
import { readDesktopSettings } from '../apps/desktop/src/config-bootstrap.js';
import { HOST_IPC } from '../apps/desktop/src/protocol.js';
import type { createDesktopUpdates } from '../apps/desktop/src/updates.js';

type UpdateHooks = Pick<
  Parameters<typeof createDesktopUpdates>[0],
  'prepareInstall' | 'recoverInstall'
>;

async function withDesktopHost(
  test: (host: {
    app: EventEmitter & { isHidden: () => boolean };
    powerMonitor: EventEmitter & { isOnBatteryPower: () => boolean };
    enforce: ReturnType<typeof vi.fn<() => Promise<void>>>;
    expire: ReturnType<typeof vi.fn<() => void>>;
    updates: UpdateHooks;
    syncReminders: () => Promise<void>;
    webContents: EventEmitter;
    activity: () => unknown[];
    setStartupDark: (dark: unknown, childFrame?: boolean) => unknown;
    startup: string[];
    dismissPoster: ReturnType<typeof vi.fn>;
    settingsPath: string;
    acquireCaptureWakeLock: () => void;
    showWindow: () => void;
    setAppHidden: (hidden: boolean) => void;
  }) => void | Promise<void>,
  duringStartupMaintenance?: (powerMonitor: EventEmitter) => void,
  options?: {
    initialIdleState?: 'active' | 'idle' | 'locked' | 'unknown';
    nextExpiryDelayMs?: () => number | null;
    firstLaunch?: boolean;
  }
) {
  const root = await mkdtemp(join(tmpdir(), 'keeco-desktop-lifecycle-'));
  const desktopPath = fileURLToPath(new URL('../apps/desktop/', import.meta.url));
  const origin = 'http://127.0.0.1:43210';
  const enteredMaintenance = Promise.withResolvers<void>();
  const releaseMaintenance = Promise.withResolvers<void>();
  const ready = Promise.withResolvers<UpdateHooks>();
  const enforce = vi.fn(() => {
    enteredMaintenance.resolve();
    return releaseMaintenance.promise;
  });
  const expire = vi.fn<() => void>();
  let syncReminders!: () => Promise<void>;
  const noop = () => undefined;
  const startup: string[] = [];
  const dismissPoster = vi.fn();
  vi.doMock('../apps/desktop/src/startup-poster.js', () => ({
    startStartupPoster: (
      ...args: Parameters<typeof import('../apps/desktop/src/startup-poster.js').startStartupPoster>
    ) => {
      startup.push('poster');
      args[5]('klein');
      return dismissPoster;
    }
  }));
  let backgroundThrottling = true;
  let windowUrl = '';
  const webContents = Object.assign(new EventEmitter(), {
    mainFrame: {
      parent: null,
      get url() {
        return windowUrl;
      }
    },
    isDestroyed: () => false,
    isCrashed: () => false,
    getURL: () => windowUrl,
    executeJavaScript: async () => {},
    getBackgroundThrottling: () => backgroundThrottling,
    setBackgroundThrottling: (enabled: boolean) => {
      backgroundThrottling = enabled;
    },
    send: vi.fn<(channel: string, data: unknown) => void>()
  });
  class BrowserWindow extends EventEmitter {
    webContents = webContents;
    isDestroyed = () => false;
    isVisible = () => true;
    isMinimized = () => false;
    loadURL = async (url: string) => {
      if (url === origin + '/') startup.push('workspace');
      windowUrl = url;
    };
    show = () => this.emit('show');
    focus = noop;
  }
  const handlers = new Map<string, (event: unknown, arg?: unknown) => unknown>();
  let appHidden = false;
  const powerMonitor = Object.assign(new EventEmitter(), {
    isOnBatteryPower: () => false,
    getSystemIdleState: () => options?.initialIdleState ?? 'active'
  });
  const app = Object.assign(new EventEmitter(), {
    isPackaged: false,
    whenReady: async () => {},
    requestSingleInstanceLock: () => true,
    getPath: () => root,
    getAppPath: () => desktopPath,
    getPreferredSystemLanguages: () => [options?.firstLaunch ? 'zh-CN' : 'en-US'],
    getVersion: () => '0.0.0-test',
    isHidden: () => appHidden,
    show: noop,
    setAppUserModelId: noop,
    setName: noop,
    enableSandbox: noop,
    setAboutPanelOptions: noop,
    commandLine: { appendSwitch: noop }
  });
  vi.doMock('electron', () => ({
    app,
    BrowserWindow,
    nativeTheme: { shouldUseDarkColors: false },
    powerMonitor,
    ipcMain: {
      handle: (channel: string, listener: (event: unknown) => unknown) =>
        handlers.set(channel, listener),
      on: noop
    },
    powerSaveBlocker: { start: () => 1, stop: noop },
    Menu: { setApplicationMenu: noop, buildFromTemplate: noop, getApplicationMenu: noop },
    safeStorage: {},
    session: {
      defaultSession: {
        setSpellCheckerEnabled: noop,
        setDisplayMediaRequestHandler: noop,
        setPermissionRequestHandler: noop,
        setPermissionCheckHandler: noop,
        on: noop
      }
    }
  }));
  vi.doMock('../apps/desktop/src/cache-maintenance.js', () => ({
    HTTP_CACHE_BUDGET: 256 * 1024 * 1024,
    DesktopCacheMaintenance: class {
      enforce = enforce;
    }
  }));
  vi.doMock('../apps/desktop/src/updates.js', () => ({
    createDesktopUpdates: async (hooks: UpdateHooks) => ({
      start: () => ready.resolve(hooks)
    })
  }));
  vi.doMock('../apps/desktop/src/config-bootstrap.js', async (importOriginal) => {
    const actual = await importOriginal<typeof import('../apps/desktop/src/config-bootstrap.js')>();
    return {
      ...actual,
      parseDesktopArgs: () =>
        actual.parseDesktopArgs([
          '--no-tray',
          '--backend-entry',
          join(desktopPath, 'src', 'main.ts'),
          '--node-binary',
          process.execPath
        ]),
      prepareDesktopConfig: async () => ({
        origin,
        port: 43210,
        configPath: join(root, 'config.yaml'),
        created: !!options?.firstLaunch
      }),
      writeJsonAtomically: async () => {}
    };
  });
  vi.doMock('../apps/desktop/src/vault.js', () => ({
    OsKeyVault: class {
      status = async () => ({ state: 'unavailable', keyCount: 0, reason: 'test_vault' });
    }
  }));
  vi.doMock('../apps/desktop/src/host-control.js', () => ({
    HostControlServer: {
      start: async ({ syncAgendaReminders }: { syncAgendaReminders: () => Promise<void> }) => {
        syncReminders = syncAgendaReminders;
        return { socketPath: 'test-socket', noncePath: 'test-nonce' };
      }
    }
  }));
  vi.doMock('../apps/desktop/src/backend-supervisor.js', async (importOriginal) => ({
    ...(await importOriginal<typeof import('../apps/desktop/src/backend-supervisor.js')>()),
    probeBrowserEnvironment: async () => ({}),
    BackendSupervisor: class {
      start = async () => {
        startup.push('service');
      };
      drain = async () => ({ clean: true });
      snapshot = noop;
    }
  }));
  vi.doMock('../apps/desktop/src/agenda-notifications.js', () => ({
    AgendaNotifications: class {
      expire = expire;
      sync = noop;
      nextExpiryDelayMs = options?.nextExpiryDelayMs ?? (() => null);
      dispose = noop;
    }
  }));
  vi.doMock('../apps/desktop/src/companion-window.js', () => ({
    CompanionWindow: class {
      start = async () => {};
    }
  }));
  const signals = ['SIGTERM', 'SIGINT'] as const;
  const originalSignalListeners = signals.map((signal) => process.listeners(signal));
  const stdio = [process.stdout, process.stderr];
  const originalErrorListeners = stdio.map((stream) => stream.listeners('error'));
  const hasSystemVersion = typeof process.getSystemVersion === 'function';
  if (!hasSystemVersion) process.getSystemVersion = () => '15.0';
  vi.stubGlobal(
    'fetch',
    async () => new Response('', { headers: { 'content-type': 'text/html' } })
  );
  vi.useFakeTimers({
    now: 1_000_000,
    toFake: ['Date', 'setInterval', 'clearInterval', 'setTimeout', 'clearTimeout']
  });
  try {
    vi.resetModules();
    await import('../apps/desktop/src/main.js');
    await enteredMaintenance.promise;
    duringStartupMaintenance?.(powerMonitor);
    const updates = await ready.promise;
    expect(windowUrl).toBe(`${origin}/`);
    releaseMaintenance.resolve();
    await test({
      app,
      powerMonitor,
      enforce,
      expire,
      updates,
      syncReminders,
      webContents,
      settingsPath: join(root, 'desktop-settings.json'),
      startup,
      dismissPoster,
      setStartupDark: (dark, childFrame) =>
        handlers.get(HOST_IPC.setStartupDark)!(
          {
            sender: webContents,
            senderFrame: childFrame
              ? { parent: webContents.mainFrame, url: windowUrl }
              : webContents.mainFrame
          },
          dark
        ),
      activity: () =>
        webContents.send.mock.calls
          .filter(([channel]) => channel === HOST_IPC.windowActivityChanged)
          .map(([, data]) => data),
      acquireCaptureWakeLock: () => {
        handlers.get(HOST_IPC.acquireCaptureWakeLock)!({
          sender: webContents,
          senderFrame: { parent: null, url: origin }
        });
      },
      showWindow: () => app.emit('activate'),
      setAppHidden: (hidden: boolean) => {
        appHidden = hidden;
      }
    });
  } finally {
    releaseMaintenance.resolve();
    app.emit('will-quit');
    signals.forEach((signal, index) => {
      for (const listener of process.listeners(signal)) {
        if (!originalSignalListeners[index]?.includes(listener))
          process.removeListener(signal, listener);
      }
    });
    stdio.forEach((stream, index) => {
      for (const listener of stream.listeners('error')) {
        if (!originalErrorListeners[index]?.includes(listener))
          stream.removeListener('error', listener as (error: Error) => void);
      }
    });
    if (!hasSystemVersion) Reflect.deleteProperty(process, 'getSystemVersion');
    vi.useRealTimers();
    vi.unstubAllGlobals();
    vi.doUnmock('electron');
    vi.doUnmock('../apps/desktop/src/startup-poster.js');
    vi.doUnmock('../apps/desktop/src/cache-maintenance.js');
    vi.doUnmock('../apps/desktop/src/updates.js');
    vi.doUnmock('../apps/desktop/src/config-bootstrap.js');
    vi.doUnmock('../apps/desktop/src/vault.js');
    vi.doUnmock('../apps/desktop/src/host-control.js');
    vi.doUnmock('../apps/desktop/src/backend-supervisor.js');
    vi.doUnmock('../apps/desktop/src/agenda-notifications.js');
    vi.doUnmock('../apps/desktop/src/companion-window.js');
    await rm(root, { recursive: true, force: true });
  }
}

it('starts the service and workspace without waiting for the desktop poster', async () => {
  await withDesktopHost(
    async ({ startup, dismissPoster, setStartupDark, settingsPath }) => {
      expect(startup).toEqual(['poster', 'service', 'workspace']);
      expect(dismissPoster).not.toHaveBeenCalled();
      await expect(setStartupDark(true, true)).rejects.toThrow('host_ipc_denied');
      await expect(setStartupDark(1)).rejects.toThrow('invalid_theme');
      await setStartupDark(true);
      expect(dismissPoster).toHaveBeenCalledOnce();
      expect(await readDesktopSettings(settingsPath)).toMatchObject({
        startupDark: true,
        startupPromotion: { id: 'klein', shownAt: Date.now() }
      });
    },
    undefined,
    { firstLaunch: true }
  );
});

describe('desktop power pause and window activity lifecycle', () => {
  it('defers periodic cache maintenance if the screen locks during DesktopHost.start', async () => {
    await withDesktopHost(
      ({ powerMonitor, enforce }) => {
        vi.advanceTimersByTime(30 * 60_000);
        expect(enforce).toHaveBeenCalledTimes(1);
        powerMonitor.emit('unlock-screen');
        expect(enforce).toHaveBeenCalledTimes(2);
      },
      (powerMonitor) => powerMonitor.emit('lock-screen')
    );
  });

  it('catches up overdue cache maintenance after suspend without a timer tick', async () => {
    await withDesktopHost(({ powerMonitor, enforce }) => {
      powerMonitor.emit('suspend');
      vi.setSystemTime(Date.now() + 31 * 60_000);
      expect(enforce).toHaveBeenCalledTimes(1);
      powerMonitor.emit('resume');
      expect(enforce).toHaveBeenCalledTimes(2);

      powerMonitor.emit('suspend');
      powerMonitor.emit('resume');
      expect(enforce).toHaveBeenCalledTimes(2);
    });
  });

  it('defers overdue maintenance on battery until a timer tick on AC power', async () => {
    await withDesktopHost(({ powerMonitor, enforce }) => {
      const onBattery = vi.spyOn(powerMonitor, 'isOnBatteryPower').mockReturnValue(true);
      powerMonitor.emit('suspend');
      vi.setSystemTime(Date.now() + 31 * 60_000);
      powerMonitor.emit('resume');
      expect(enforce).toHaveBeenCalledTimes(1);
      vi.advanceTimersByTime(30 * 60_000);
      expect(enforce).toHaveBeenCalledTimes(1);

      onBattery.mockReturnValue(false);
      vi.advanceTimersByTime(30 * 60_000);
      expect(enforce).toHaveBeenCalledTimes(2);
    });
  });

  it('schedules the next cache maintenance 30 minutes after catching up at minute 59', async () => {
    await withDesktopHost(({ powerMonitor, enforce }) => {
      powerMonitor.emit('lock-screen');
      vi.advanceTimersByTime(59 * 60_000);
      expect(enforce).toHaveBeenCalledTimes(1);

      powerMonitor.emit('unlock-screen');
      expect(enforce).toHaveBeenCalledTimes(2);
      vi.advanceTimersByTime(60_000);
      expect(enforce).toHaveBeenCalledTimes(2);

      vi.advanceTimersByTime(29 * 60_000 - 1);
      expect(enforce).toHaveBeenCalledTimes(2);
      vi.advanceTimersByTime(1);
      expect(enforce).toHaveBeenCalledTimes(3);
    });
  });

  it('does not poll empty reminders and replaces the deadline on sync', async () => {
    let remaining: number | null = null;
    await withDesktopHost(
      async ({ expire, syncReminders }) => {
        vi.advanceTimersByTime(60 * 60_000);
        expect(expire).not.toHaveBeenCalled();
        remaining = 60_000;
        await syncReminders();
        vi.advanceTimersByTime(40_000);
        await syncReminders();
        vi.advanceTimersByTime(59_999);
        expect(expire).not.toHaveBeenCalled();
        remaining = null;
        vi.advanceTimersByTime(100);
        expect(expire).toHaveBeenCalledTimes(1);

        remaining = 60_000;
        await syncReminders();
        remaining = null;
        await syncReminders();
        vi.advanceTimersByTime(120_000);
        expect(expire).toHaveBeenCalledTimes(1);
      },
      undefined,
      { nextExpiryDelayMs: () => remaining }
    );
  });

  it('expires reminders and rearms the lease after unlocking during update installation', async () => {
    await withDesktopHost(
      async ({ powerMonitor, enforce, expire, updates, activity }) => {
        vi.advanceTimersByTime(10_000);
        expect(expire).toHaveBeenCalledTimes(1);
        powerMonitor.emit('lock-screen');
        await updates.prepareInstall();
        powerMonitor.emit('unlock-screen');
        vi.advanceTimersByTime(10_000);
        vi.advanceTimersByTime(31 * 60_000);
        expect(enforce).toHaveBeenCalledTimes(1);
        expect(expire).toHaveBeenCalledTimes(1);
        expect(activity().at(-1)).toEqual({ visible: false, capturing: false });

        await updates.recoverInstall();
        expect(enforce).toHaveBeenCalledTimes(2);
        expect(expire).toHaveBeenCalledTimes(2);
        expect(activity().at(-1)).toEqual({ visible: true, capturing: false });
        vi.advanceTimersByTime(10_000);
        expect(expire).toHaveBeenCalledTimes(3);
      },
      undefined,
      { nextExpiryDelayMs: () => 9_950 }
    );
  });

  it('keeps the reminder lease stopped if the screen locks during installation', async () => {
    await withDesktopHost(async ({ powerMonitor, expire, updates }) => {
      await updates.prepareInstall();
      powerMonitor.emit('lock-screen');
      await updates.recoverInstall();
      vi.advanceTimersByTime(10_000);
      expect(expire).not.toHaveBeenCalled();

      powerMonitor.emit('unlock-screen');
      expect(expire).toHaveBeenCalledTimes(1);
      vi.advanceTimersByTime(10_000);
      expect(expire).toHaveBeenCalledTimes(1);
    });
  });

  it('stops an armed reminder lease on lock during installation and rearms it on recovery', async () => {
    await withDesktopHost(
      async ({ powerMonitor, expire, updates, activity }) => {
        vi.advanceTimersByTime(10_000);
        expect(expire).toHaveBeenCalledTimes(1);

        await updates.prepareInstall();
        powerMonitor.emit('lock-screen');
        vi.advanceTimersByTime(10_000);
        expect(expire).toHaveBeenCalledTimes(1);
        expect(activity().at(-1)).toEqual({ visible: false, capturing: false });

        powerMonitor.emit('unlock-screen');
        vi.advanceTimersByTime(10_000);
        expect(expire).toHaveBeenCalledTimes(1);

        await updates.recoverInstall();
        expect(expire).toHaveBeenCalledTimes(2);
        vi.advanceTimersByTime(10_000);
        expect(expire).toHaveBeenCalledTimes(3);
      },
      undefined,
      { nextExpiryDelayMs: () => 9_950 }
    );
  });

  it('preserves capture release on canceled navigation and resets activity on commit', async () => {
    await withDesktopHost(
      ({ powerMonitor, webContents, activity, acquireCaptureWakeLock, showWindow }) => {
        const nextUrl = 'http://127.0.0.1:43210/next';
        acquireCaptureWakeLock();
        powerMonitor.emit('lock-screen');
        expect(activity().at(-1)).toEqual({ visible: false, capturing: true });

        webContents.emit('did-start-navigation', {}, nextUrl, false, true);
        expect(activity().at(-1)).toEqual({ visible: false, capturing: false });

        powerMonitor.emit('unlock-screen');
        expect(activity().at(-1)).toEqual({ visible: true, capturing: false });
        const previousCount = activity().length;
        showWindow();
        expect(activity()).toHaveLength(previousCount);

        webContents.emit('did-start-navigation', {}, nextUrl, false, true);
        webContents.emit('did-navigate', {}, nextUrl, 200, 'OK');
        showWindow();
        expect(activity()).toHaveLength(previousCount + 1);
        expect(activity().at(-1)).toEqual({ visible: true, capturing: false });
      }
    );
  });

  it('tracks suspend and lock-screen independently before unpausing', () => {
    const monitor = new EventEmitter();
    const controller = new PowerPauseController();
    const transitions: boolean[] = [];
    const dispose = bindPowerPauseHandlers(monitor, controller, (paused) =>
      transitions.push(paused)
    );

    monitor.emit('lock-screen');
    expect(controller.isPaused()).toBe(true);
    expect(transitions).toEqual([true]);

    monitor.emit('suspend');
    expect(controller.isPaused()).toBe(true);
    expect(transitions).toEqual([true]);

    // Waking to a locked screen must keep timers paused until unlock.
    monitor.emit('resume');
    expect(controller.isPaused()).toBe(true);
    expect(transitions).toEqual([true]);

    monitor.emit('unlock-screen');
    expect(controller.isPaused()).toBe(false);
    expect(transitions).toEqual([true, false]);

    // Suspend -> resume works without lock events.
    monitor.emit('suspend');
    monitor.emit('resume');
    expect(controller.isPaused()).toBe(false);
    expect(transitions).toEqual([true, false, true, false]);

    dispose();
    monitor.emit('suspend');
    expect(controller.isPaused()).toBe(false);
    expect(transitions).toEqual([true, false, true, false]);
  });

  it('reflects macOS app hide, deduplicates unchanged activity, and suppresses during pause', () => {
    const tracker = new WindowActivityTracker();

    expect(
      computeWindowActivity({
        windowVisible: true,
        windowMinimized: false,
        capturing: true,
        appHidden: true,
        paused: false
      })
    ).toEqual({ visible: false, capturing: true });

    // Initial show emits visible: true; unrelated focus resign with appHidden=false deduplicates.
    expect(
      tracker.nextEmission({
        windowVisible: true,
        windowMinimized: false,
        capturing: true,
        appHidden: false,
        paused: false,
        baseVisible: true
      })
    ).toEqual({ visible: true, capturing: true });

    expect(
      tracker.nextEmission({
        windowVisible: true,
        windowMinimized: false,
        capturing: true,
        appHidden: false,
        paused: false
      })
    ).toBeNull();

    // Cmd+H sets appHidden=true and transitions visible -> false once.
    expect(
      tracker.nextEmission({
        windowVisible: true,
        windowMinimized: false,
        capturing: true,
        appHidden: true,
        paused: false
      })
    ).toEqual({ visible: false, capturing: true });

    // Unhiding restores visible -> true.
    expect(
      tracker.nextEmission({
        windowVisible: true,
        windowMinimized: false,
        capturing: true,
        appHidden: false,
        paused: false
      })
    ).toEqual({ visible: true, capturing: true });

    // Power pause transitions visible -> false once, suppresses noise, then resumes.
    expect(tracker.pauseTransitionEmission(true, true)).toEqual({
      visible: false,
      capturing: true
    });
    expect(
      tracker.nextEmission({
        windowVisible: true,
        windowMinimized: false,
        capturing: true,
        appHidden: false,
        paused: true,
        baseVisible: true
      })
    ).toBeNull();
    // Stopping capture while paused still emits capturing: false while keeping visible: false.
    expect(
      tracker.nextEmission({
        windowVisible: true,
        windowMinimized: false,
        capturing: false,
        appHidden: false,
        paused: true
      })
    ).toEqual({ visible: false, capturing: false });
    expect(
      tracker.nextEmission({
        windowVisible: true,
        windowMinimized: false,
        capturing: false,
        appHidden: false,
        paused: true
      })
    ).toBeNull();
    expect(
      tracker.nextEmission({
        windowVisible: true,
        windowMinimized: false,
        capturing: false,
        appHidden: false,
        paused: false
      })
    ).toEqual({ visible: true, capturing: false });

    // Even when minimized before pause, stopping capture while paused propagates.
    tracker.reset();
    expect(
      tracker.nextEmission({
        windowVisible: true,
        windowMinimized: true,
        capturing: true,
        appHidden: false,
        paused: false
      })
    ).toEqual({ visible: false, capturing: true });
    expect(tracker.pauseTransitionEmission(false, true)).toBeNull();
    expect(
      tracker.nextEmission({
        windowVisible: true,
        windowMinimized: true,
        capturing: false,
        appHidden: false,
        paused: true
      })
    ).toEqual({ visible: false, capturing: false });

    tracker.reset();
    expect(
      tracker.nextEmission({
        windowVisible: true,
        windowMinimized: false,
        capturing: true,
        appHidden: false,
        paused: false
      })
    ).toEqual({ visible: true, capturing: true });
  });

  it('expires active agenda notifications once after screen lock without recurring interval, seeds locked startup, clamps backward clock jumps, and tracks macOS deferred hide/unhide', async () => {
    let lockExpired = true;
    const expiryDelay = vi.fn(() => (lockExpired ? null : 45_000));
    await withDesktopHost(
      async ({ app, powerMonitor, enforce, expire, activity, setAppHidden }) => {
        expire.mockImplementation(() => {
          lockExpired = true;
        });
        // Startup is locked with no pending notifications.
        vi.advanceTimersByTime(35 * 60_000);
        expect(enforce).toHaveBeenCalledTimes(1);
        expect(expire).not.toHaveBeenCalled();

        // Simulate backward clock jump before unlock: maintenance delay must stay clamped <= 30 min.
        vi.setSystemTime(100_000);
        powerMonitor.emit('unlock-screen');
        expect(expire).toHaveBeenCalledTimes(1);
        vi.advanceTimersByTime(30 * 60_000);
        expect(enforce).toHaveBeenCalledTimes(2);

        // Lock screen schedules one-shot expiry at remaining deadline (~45s); if a heartbeat pushes the
        // deadline out once, the timer re-arms and still clears cleanly without a 10s interval.
        lockExpired = false;
        const countBeforeLock = expire.mock.calls.length;
        expire.mockImplementationOnce(() => {
          lockExpired = false;
        });
        powerMonitor.emit('lock-screen');
        vi.advanceTimersByTime(44_900);
        expect(expire).toHaveBeenCalledTimes(countBeforeLock);
        vi.advanceTimersByTime(200);
        expect(expire).toHaveBeenCalledTimes(countBeforeLock + 1);
        vi.advanceTimersByTime(45_100);
        expect(expire).toHaveBeenCalledTimes(countBeforeLock + 2);
        vi.advanceTimersByTime(60_000);
        expect(expire).toHaveBeenCalledTimes(countBeforeLock + 2);

        powerMonitor.emit('unlock-screen');
        if (process.platform === 'darwin') {
          app.emit('did-resign-active');
          setAppHidden(true);
          await new Promise((r) => setImmediate(r));
          expect(activity().at(-1)).toEqual({ visible: false, capturing: false });
          setAppHidden(false);
          app.emit('did-become-active');
          expect(activity().at(-1)).toEqual({ visible: true, capturing: false });
        }
      },
      undefined,
      { initialIdleState: 'locked', nextExpiryDelayMs: expiryDelay }
    );
  });
});
