import {
  desktopConnectionLink,
  desktopConnectionProtocol,
  readDesktopConnectionLink
} from '@keeco/contracts';
import { desktopLanguage, desktopText, type DesktopLanguage } from './localization.js';
import { createSystemCalendar } from './system-calendar.js';
import { createMeetingLauncher } from './meeting-launch.js';
import { createSystemProxyResolver } from './system-proxy.js';
import { DesktopCacheMaintenance, HTTP_CACHE_BUDGET } from './cache-maintenance.js';
/**
 * KeeCo desktop host — Electron main process.
 *
 * Boundaries this file enforces:
 * - One business runtime only: the managed Node 24 backend process. The main
 *   process never mounts a Cordis Context and never runs business code.
 * - The renderer is the existing web client on one loopback origin, with Node
 *   integration off and sandbox on. Host capabilities reach it only through the
 *   narrow preload bridge and sender-checked IPC.
 * - Secrets: the master key lives in the OS keychain (safeStorage) and reaches
 *   the backend only over the private host-control channel.
 * - Lifecycle: single instance; window close hides to the tray when a tray
 *   exists; real quit drains the backend with a bounded timeout.
 */

import {
  app,
  BrowserWindow,
  dialog,
  ipcMain,
  Menu,
  nativeImage,
  nativeTheme,
  Notification,
  powerMonitor,
  powerSaveBlocker,
  safeStorage,
  session,
  shell,
  Tray,
  type Event as ElectronEvent,
  type IpcMainInvokeEvent,
  type MessageBoxOptions,
  type NativeImage,
  type OpenDialogOptions
} from 'electron';
import { createHash, randomBytes } from 'node:crypto';
import { once } from 'node:events';
import { existsSync } from 'node:fs';
import { mkdir, readFile, stat, statfs } from 'node:fs/promises';
import { basename, extname, isAbsolute, join } from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  BackendSupervisor,
  buildBackendEnvironment,
  installedBrowserEnvironment,
  type BackendExitReport
} from './backend-supervisor.js';
import type { ControlFileSelectionPort } from './control-core.js';
import {
  BASE_STARTUP_TIMEOUT_MS,
  DesktopBootstrapError,
  resolveStartupTimeoutMs,
  dataRootLabel,
  desktopLayout,
  ensureDesktopDirectories,
  parseDesktopArgs,
  prepareDesktopConfig,
  readDesktopSettings,
  resolveDataRoot,
  writeDesktopSettings,
  writeJsonAtomically,
  type DesktopArgs,
  type DesktopLayout,
  type DesktopSettings,
  type PreparedDesktopConfig
} from './config-bootstrap.js';
import { installSystemAudio, supportsSystemAudio } from './system-audio.js';
import { installCaptureWakeLocks } from './capture-wake-lock.js';
import {
  bindPowerPauseHandlers,
  computeWindowActivity,
  PowerPauseController,
  WindowActivityTracker,
  type WindowActivityInput,
  type WindowActivitySnapshot
} from './desktop-lifecycle-policy.js';
import { AgendaNotifications } from './agenda-notifications.js';
import { NativeBrowserHost } from './native-browser.js';
import { HostControlServer } from './host-control.js';
import {
  HOST_IPC,
  HOST_PROTOCOL_VERSION,
  type BackendSnapshot,
  type ChosenFile,
  type DataRootChoice,
  type DesktopHostStatus,
  type PickFilesOptions,
  type VaultSnapshot
} from './protocol.js';
import { OsKeyVault, VaultError } from './vault.js';
import { confirmLocalFolder } from './local-folder-trust.js';
import { NativeDialogPresenter } from './native-dialog-presenter.js';
import { LocalFiles } from './local-files.js';
import { registerLocalFiles } from './local-files-ipc.js';
import { SecurityScopedFolders } from './security-scoped-folders.js';
import {
  createSenderGuard,
  installSessionGuards,
  installWebContentsGuards
} from './window-security.js';

import { applicationMenu } from './application-menu.js';
import {
  RendererRecoveryPolicy,
  recoveryTimestamp,
  confirmMissingRenderer
} from './renderer-recovery.js';
import { startupDiagnostic, startupTimeoutCopy } from './startup-diagnostic.js';
import {
  darkStartupBackground,
  fatalPageUrl,
  lightStartupBackground,
  ringTickScript,
  startupCompleteScript,
  startupPageUrl,
  startupStageLabel,
  startupStageScript,
  type DesktopStartupStage
} from './startup-page.js';
import type {
  LocalHostStartupProgress,
  LocalHostStartupStage
} from '@keeco/contracts/local-browser-access';
import { createDesktopUpdates } from './updates.js';
import type { DesktopUpdateController } from './update-controller.js';

// Stdout and stderr are pipes whenever the host is launched from a terminal or
// supervisor. If that reader goes away while the host keeps running (an
// orphaned dev host with PPID 1), every console write raises EPIPE and
// Electron surfaces each one as a modal "JavaScript error in the main
// process" dialog. Losing a log line is acceptable; losing the host is not.
// Attach the listener before any module-level code can log.
for (const stdio of [process.stdout, process.stderr]) {
  stdio?.on?.('error', (error: NodeJS.ErrnoException) => {
    if (error.code === 'EPIPE') return;
    throw error;
  });
}

const APP_NAME = 'KeeCo';
// The backend verifies an online SQLite backup before applying a migration.
// Baseline raised from 120s: measured cold starts on slow disks sit near the
// old ceiling before the backend bundle lands, and a timeout must not be the
// first-run experience.
/** Mirrors @keeco/storage personal data capacity warnings. */
const LOW_DISK_FREE_BYTES = 1024 * 1024 * 1024;
const LOW_DISK_FREE_RATIO = 0.1;
const DRAIN_TIMEOUT_MS = 15_000;
const RENDERER_QUIT_TIMEOUT_MS = 2_000;
const MAX_BACKEND_RESTARTS = 3;
const CACHE_MAINTENANCE_INTERVAL_MS = 30 * 60_000;
const FILE_TOKEN_TTL_MS = 10 * 60 * 1000;
const MAX_PICKED_FILES = 32;

const HERE = fileURLToPath(new URL('.', import.meta.url));

// Tray icons ship as real assets (resources/icons/, see
// scripts/generate-tray-icons.mjs): a multi-size ICO on Windows so the shell
// picks the right frame per DPI, a PNG elsewhere. The previous icon was a
// hard-coded 16x16 solid teal circle, which is what the tray showed instead
// of the app icon.
function trayIconFile(): string {
  return process.platform === 'win32' ? 'keeco-tray.ico' : 'keeco-tray.png';
}

function loadTrayIcon(): NativeImage {
  const file = trayIconFile();
  const candidates = [
    // Packaged: extraResources copies resources/icons next to the app bundle.
    join(process.resourcesPath, 'icons', file),
    // Development: apps/desktop/dist/main.js → apps/desktop/resources/icons.
    join(HERE, '..', 'resources', 'icons', file),
    // ICO decoding can vary; every platform can fall back to a PNG frame.
    join(process.resourcesPath, 'icons', 'keeco-tray.png'),
    join(HERE, '..', 'resources', 'icons', 'keeco-tray.png')
  ];
  for (const candidate of candidates) {
    if (!existsSync(candidate)) continue;
    const image = nativeImage.createFromPath(candidate);
    if (!image.isEmpty()) return image;
  }
  return nativeImage.createEmpty();
}

// Window/taskbar icon, same single-source chain as the tray (all derived from
// public/keeco.png — see scripts/generate-tray-icons.mjs). Packaged builds
// read the byte-identical copy shipped under resources/icons; the npm dev
// host reads the repo source directly. Without an explicit icon the dev
// windows show Electron's default, and Windows groups taskbar windows by
// their window icon before any shortcut/AppUserModelID branding applies.
function windowIconPath(): string | undefined {
  const candidate = app.isPackaged
    ? join(process.resourcesPath, 'icons', 'keeco.png')
    : fileURLToPath(new URL('../../../public/keeco.png', import.meta.url));
  return existsSync(candidate) ? candidate : undefined;
}

/** Backend stage vocabulary → progress-ring page stage. */
function pageStageForBackendStage(
  stage: LocalHostStartupStage | DesktopStartupStage
): DesktopStartupStage {
  return stage === 'module-load-start'
    ? 'environment'
    : stage === 'local-data'
      ? 'local-data'
      : stage === 'interface'
        ? 'interface'
        : 'builtin-apps';
}

const launchArgs = parseDesktopArgs(process.argv.slice(1));
if (launchArgs.devBrowser && app.isPackaged)
  throw new Error('Browser development requires a workspace host.');
if (
  launchArgs.acceptance &&
  (!launchArgs.dataRoot || !app.commandLine.hasSwitch('user-data-dir'))
) {
  throw new Error('Desktop acceptance requires explicit --data-root and --user-data-dir');
}
// An isolated data directory alone does not isolate Chromium's macOS keychain
// service. Give acceptance runs their own service before app readiness; never
// ask a test build to read or replace the daily app's Safe Storage key.
app.setName(
  launchArgs.acceptance
    ? `KeeCo Acceptance ${createHash('sha256').update(launchArgs.dataRoot!).digest('hex').slice(0, 16)}`
    : APP_NAME
);
app.enableSandbox();
app.commandLine.appendSwitch('disk-cache-size', String(HTTP_CACHE_BUDGET));

class FileSelections implements ControlFileSelectionPort {
  private readonly entries = new Map<string, { path: string; name: string; expiresAt: number }>();

  add(path: string): string {
    this.prune();
    const token = `fsel_${randomBytes(16).toString('hex')}`;
    this.entries.set(token, {
      path,
      name: basename(path),
      expiresAt: Date.now() + FILE_TOKEN_TTL_MS
    });
    return token;
  }

  resolve(token: string): { path: string; name: string } | null {
    this.prune();
    const entry = this.entries.get(token);
    if (entry === undefined) return null;
    // One-time: a resolved token is gone even if the backend asks again.
    this.entries.delete(token);
    return { path: entry.path, name: entry.name };
  }

  private prune(): void {
    const now = Date.now();
    for (const [token, entry] of this.entries) {
      if (entry.expiresAt <= now) this.entries.delete(token);
    }
  }
}

class DesktopHost {
  private caches: DesktopCacheMaintenance | undefined;
  private updates: DesktopUpdateController | null = null;
  private readonly args: DesktopArgs;
  private agendaNotifications: AgendaNotifications | null = null;
  private reminderLease: ReturnType<typeof setInterval> | null = null;
  private reminderLockExpiryTimer: ReturnType<typeof setTimeout> | null = null;
  private readonly powerPause = new PowerPauseController();
  private readonly windowActivityTracker = new WindowActivityTracker();
  private cacheTimer: ReturnType<typeof setTimeout> | null = null;
  private deferredCacheMaintenance = false;
  private nextCacheMaintenanceAtMs = 0;
  private hiddenSyncTimer: ReturnType<typeof setImmediate> | null = null;
  private window: BrowserWindow | null = null;
  private startupUrl: string | null = null;
  private tray: Tray | null = null;
  private trayReason: string | null = null;
  private supervisor: BackendSupervisor | null = null;
  private startupTimeoutMs = BASE_STARTUP_TIMEOUT_MS;
  private ringTicker: ReturnType<typeof setInterval> | null = null;
  private pageStartedAtMs = 0;
  private control: HostControlServer | null = null;
  private nativeBrowser = new NativeBrowserHost(() => this.window);
  private vault: OsKeyVault | null = null;
  private folderGrants: SecurityScopedFolders | null = null;
  private layout: DesktopLayout | null = null;
  private config: PreparedDesktopConfig | null = null;
  private origin: string | null = null;
  private files = new FileSelections();
  private localFiles?: LocalFiles;
  private settingsPath = '';
  private language: DesktopLanguage = 'zh-CN';
  private settingsWrites: Promise<void> = Promise.resolve();
  private saveSettings(
    patch: Partial<import('./config-bootstrap.js').DesktopSettings>
  ): Promise<void> {
    const write = this.settingsWrites
      .catch(() => {})
      .then(async () => {
        const previous = await readDesktopSettings(this.settingsPath);
        await writeDesktopSettings(this.settingsPath, { ...previous, ...patch }, process.platform);
      });
    this.settingsWrites = write;
    return write;
  }
  private homeDir = '';
  private defaultRoot = '';
  private activeRoot = '';
  private dataRootCustom = false;
  private pendingDataRoot: string | null = null;
  private vaultSnapshot: VaultSnapshot = {
    state: 'unavailable',
    backend: 'none',
    platform: process.platform,
    keyCount: 0,
    reason: 'vault_not_initialized'
  };
  private fatalError: { code: string; message: string } | null = null;
  private lastStatus: DesktopHostStatus | null = null;
  private statusWriteChain: Promise<void> = Promise.resolve();
  private quitting = false;
  private shutdownComplete = false;
  private shutdownPromise: Promise<void> | null = null;
  private relaunchRequested = false;
  private exitCode = 0;
  private rendererRecovery = new RendererRecoveryPolicy(null);
  private rendererRecoveryPath = '';
  private rendererRecoveryTimer: ReturnType<typeof setTimeout> | null = null;
  private cancelRendererExitConfirmation: (() => void) | null = null;
  private recoveryDialogOpen = false;
  private navigationReady = false;
  private pendingAgendaEvent: string | null = null;
  private pendingConnectionLink: string | null = null;

  constructor(args: DesktopArgs) {
    this.args = args;
  }

  async start(): Promise<void> {
    // Match electron-builder.yml so installed Windows shortcuts and native toasts share an identity.
    // Development hosts skip the AUMI on purpose: a registered dev entry would
    // appear in Start Menu search, and launching it just starts a bare Electron
    // shell with no app — the dev taskbar identity rides on the rcedit'ed exe
    // metadata instead.
    if (process.platform === 'win32' && app.isPackaged) app.setAppUserModelId('com.keeco.desktop');
    await app.whenReady();
    this.settingsPath = join(app.getPath('userData'), 'desktop-settings.json');
    const settings = await readDesktopSettings(this.settingsPath);
    this.language = settings.language ?? desktopLanguage(app.getLocale());
    // Packaged apps use their bundle icon; the npm development host otherwise
    // keeps Electron's default Dock icon. Leave its keychain identity untouched.
    if (!app.isPackaged && app.dock) {
      const artwork = nativeImage
        .createFromPath(fileURLToPath(new URL('../../../public/keeco.png', import.meta.url)))
        .resize({ width: 824, height: 824, quality: 'best' })
        .toBitmap();
      // Keep a 100px transparent inset on a 1024px canvas so the artwork has
      // the same visual size as neighboring macOS application icons.
      const canvas = Buffer.alloc(1024 * 1024 * 4);
      for (let row = 0; row < 824; row++) {
        artwork.copy(canvas, ((row + 100) * 1024 + 100) * 4, row * 824 * 4, (row + 1) * 824 * 4);
      }
      app.dock.setIcon(nativeImage.createFromBitmap(canvas, { width: 1024, height: 1024 }));
    }
    this.installMenu();
    session.defaultSession.setSpellCheckerEnabled(false);
    const caches = new DesktopCacheMaintenance(
      session.defaultSession,
      join(app.getPath('sessionData'), 'Code Cache')
    );
    this.caches = caches;
    try {
      if (
        typeof powerMonitor.getSystemIdleState === 'function' &&
        powerMonitor.getSystemIdleState(1) === 'locked'
      ) {
        this.powerPause.onLockScreen();
      }
    } catch {
      /* Platform may omit idle-state inspection at startup. */
    }
    const disposePowerPause = bindPowerPauseHandlers(powerMonitor, this.powerPause, (paused) =>
      this.handlePowerPauseChanged(paused)
    );
    app.once('will-quit', disposePowerPause);
    const onDidResignActive = () => this.scheduleAppVisibilitySync();
    const onDidBecomeActive = () => {
      this.clearHiddenSyncTimer();
      this.publishWindowActivity();
    };
    if (process.platform === 'darwin') {
      app.on('did-resign-active', onDidResignActive);
      app.on('did-become-active', onDidBecomeActive);
    }
    app.once('will-quit', () => {
      this.clearCacheMaintenanceTimer();
      this.clearHiddenSyncTimer();
      this.clearReminderLease();
      this.clearReminderLockExpiryTimer();
      if (process.platform === 'darwin') {
        app.removeListener('did-resign-active', onDidResignActive);
        app.removeListener('did-become-active', onDidBecomeActive);
      }
    });
    installWebContentsGuards(
      app,
      () => this.origin,
      (contents) => this.nativeBrowser.owns(contents),
      (contents, preferences, params) =>
        this.nativeBrowser.allowWebview(contents, preferences, params)
    );
    app.once('will-quit', () => {
      void this.nativeBrowser.dispose();
    });
    const systemAudio = installSystemAudio(
      session.defaultSession,
      () => this.window?.webContents,
      () => this.origin,
      () =>
        supportsSystemAudio(
          process.platform,
          process.platform === 'darwin' ? process.getSystemVersion() : '',
          app.isPackaged
        )
    );
    installSessionGuards(session.defaultSession, () => this.origin, systemAudio);
    this.registerIpc();

    try {
      if (this.quitting) return;
      if (!this.args.devBrowser || this.args.withDesktopWindow) {
        const logo = await readFile(
          app.isPackaged
            ? join(process.resourcesPath, 'dist', 'client', 'logo-mark.svg')
            : new URL('../../../public/logo-mark.svg', import.meta.url),
          'base64'
        ).catch(() => '');
        if (this.quitting) return;
        const window = this.createWindow();
        await window.loadURL(startupPageUrl(this.language, logo));
        if (this.quitting || window.isDestroyed()) return;
        this.startupUrl = window.webContents.getURL();
        this.pageStartedAtMs = Date.now();
        this.startRingTicker();
        window.show();
      }

      // Run once before loading the client, then infrequently while the host lives.
      await caches.enforce().catch(() => undefined);
      if (this.quitting) return;
      this.scheduleCacheMaintenance();
      this.updates = await createDesktopUpdates({
        currentVersion: app.getVersion(),
        appleStore: process.mas === true,
        packaged: app.isPackaged,
        acceptance: this.args.acceptance,
        resources: process.resourcesPath,
        openDownload: (url) => shell.openExternal(url),
        changed: (state) => {
          const contents = this.window?.webContents;
          if (contents && !contents.isDestroyed()) contents.send(HOST_IPC.updateChanged, state);
        },
        prepareInstall: async () => {
          if (this.quitting) throw new Error('update_host_stopping');
          const report = await this.supervisor?.drain();
          if (!report?.clean) throw new Error('update_backend_drain_failed');
          this.quitting = true;
          this.clearReminderLease();
          this.clearReminderLockExpiryTimer();
          this.clearCacheMaintenanceTimer();
        },
        recoverInstall: async () => {
          if (this.shutdownPromise) return;
          this.quitting = false;
          this.handlePowerPauseChanged(this.powerPause.isPaused());
          await this.startBackend();
          await this.loadRenderer();
        }
      });
      if (this.quitting) return;
      await this.prepareHost(settings);
      if (this.quitting) return;
      await this.startBackend();
      if (this.quitting) return;
      if (this.args.devBrowser) {
        if (!this.args.withDesktopWindow) app.dock?.hide();
        if (this.args.devBrowser === 'open') {
          await this.openInBrowser();
          this.log('browser_opened');
        }
        if (!this.args.withDesktopWindow) {
          this.publishStatus();
          return;
        }
      }
      if (this.quitting) return;
      this.createTray();
      await this.showStartupStage('interface');
      await this.completeStartupRing();
      this.stopRingTicker();
      this.startupUrl = null;
      await this.loadRenderer(false);
      if (this.quitting) return;
      this.log('desktop_window_ready');
      this.updates.start();
    } catch (error) {
      this.stopRingTicker();
      this.startupUrl = null;
      this.reportFatal(error);
    }
    this.publishStatus();
  }

  /* ---------------------------------------------------------------------- */
  /* Startup                                                                 */
  /* ---------------------------------------------------------------------- */

  private async prepareHost(settings: DesktopSettings): Promise<void> {
    const platform = process.platform;
    this.homeDir = app.getPath('home');
    const userData = app.getPath('userData');
    await mkdir(userData, { recursive: true, mode: 0o700 }).catch(() => undefined);
    if (process.mas) {
      this.folderGrants = new SecurityScopedFolders(
        join(userData, 'folder-grants.encrypted'),
        safeStorage,
        (bookmark) => {
          const stop = app.startAccessingSecurityScopedResource(bookmark);
          return () => {
            stop();
          };
        },
        () => this.log('project_folder_grant_unavailable')
      );
      await this.folderGrants.restore();
    }
    this.rendererRecoveryPath = join(userData, 'renderer-recovery.json');
    let lastRestart: number | null = null;
    try {
      lastRestart = recoveryTimestamp(
        JSON.parse(await readFile(this.rendererRecoveryPath, 'utf8'))
      );
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') lastRestart = 0;
    }
    this.rendererRecovery = new RendererRecoveryPolicy(lastRestart);
    if (platform === 'darwin' || platform === 'win32') {
      const trusted = new Set(settings.trustedLocalFolders ?? []);
      this.localFiles = new LocalFiles({
        remembered: (id) => trusted.has(id),
        remember: async (id, enabled) => {
          const next = new Set(trusted);
          if (enabled) next.add(id);
          else next.delete(id);
          await this.saveSettings({ trustedLocalFolders: [...next] });
          if (enabled) trusted.add(id);
          else trusted.delete(id);
        },
        confirm: async (path) =>
          this.window ? confirmLocalFolder(this.window, path, this.language) : 'cancel',
        ...(platform === 'darwin' && {
          openDocument: (reference: string) => shell.openPath(reference)
        }),
        reveal: (path) => shell.showItemInFolder(path)
      });
    }
    this.defaultRoot = join(this.homeDir, '.keeco');

    let resolution = resolveDataRoot({
      argvValue: this.args.dataRoot,
      settingsValue: settings.dataRoot,
      defaultRoot: this.defaultRoot
    });
    try {
      await ensureDesktopDirectories(
        desktopLayout(resolution.path, platform, app.getPath('temp')),
        platform
      );
    } catch {
      // A restricted host (read-only HOME, managed device) maps the logical
      // `.keeco` layout onto the app-private directory instead of failing.
      if (this.args.dataRoot !== null || resolution.path !== this.defaultRoot) {
        throw new DesktopBootstrapError(
          'desktop_data_root_unwritable',
          'The chosen data root is not writable on this host.'
        );
      }
      const fallback = join(userData, 'data');
      await ensureDesktopDirectories(
        desktopLayout(fallback, platform, app.getPath('temp')),
        platform
      );
      resolution = { path: fallback, custom: true };
    }

    this.activeRoot = resolution.path;
    this.dataRootCustom = resolution.custom;
    this.layout = desktopLayout(this.activeRoot, platform, app.getPath('temp'));

    this.vault = new OsKeyVault({
      directory: this.layout.vault,
      safeStorage,
      platform
    });
    await this.refreshVault();
    if (platform === 'darwin' && this.vaultSnapshot.reason === 'os_keychain_unavailable') {
      // A denied Keychain prompt must not start another reader in the managed backend.
      throw new Error('host_key_unavailable');
    }

    const templatePath = app.isPackaged
      ? join(process.resourcesPath, 'config.desktop.yaml')
      : join(app.getAppPath(), 'resources', 'config.desktop.yaml');
    const templateText = await readFile(templatePath, 'utf8').catch(() => {
      throw new DesktopBootstrapError(
        'desktop_template_missing',
        'The desktop config template is missing.'
      );
    });
    if (this.quitting) return;

    const agendaNotifications = new AgendaNotifications({
      supported: () => Notification.isSupported(),
      create: (options) => new Notification(options),
      open: (eventId) => {
        const window = this.window;
        if (!window || window.isDestroyed() || this.quitting || !this.origin) return;
        this.pendingAgendaEvent = eventId;
        this.show();
        this.flushAgendaNavigation();
      }
    });
    this.agendaNotifications = agendaNotifications;
    this.startReminderLease();
    app.once('will-quit', () => {
      this.clearReminderLease();
      agendaNotifications.dispose();
    });
    const systemCalendar = createSystemCalendar(
      app.isPackaged
        ? join(process.resourcesPath, 'native', 'system-calendar')
        : join(app.getAppPath(), 'dist', 'native', 'system-calendar'),
      process.platform === 'darwin'
    );
    app.once('will-quit', () => systemCalendar.dispose());
    const control = await HostControlServer.start({
      ...(!this.args.devBrowser || this.args.withDesktopWindow
        ? { nativeBrowser: this.nativeBrowser }
        : {}),
      socketPath: this.layout.socketPath,
      noncePath: this.layout.noncePath,
      vault: this.vault,
      files: this.files,
      onBatteryPower: () => powerMonitor.isOnBatteryPower(),
      resolveSystemProxy: createSystemProxyResolver((url) =>
        session.defaultSession.resolveProxy(url)
      ),
      openMeeting: createMeetingLauncher({
        applicationForProtocol: (url) => app.getApplicationNameForProtocol(url),
        openExternal: (url) => shell.openExternal(url)
      }),
      systemCalendar,
      syncAgendaReminders: async (batch) => {
        const receipt = agendaNotifications.sync(batch);
        if (this.powerPause.isPaused() && !this.quitting) this.scheduleReminderLockExpiry();
        return receipt;
      },
      chooseProject: async () => {
        const options: OpenDialogOptions = {
          title: desktopText('选择本地项目文件夹', this.language),
          buttonLabel: desktopText('选择项目', this.language),
          securityScopedBookmarks: process.mas === true,
          properties: ['openDirectory', 'createDirectory']
        };
        const result = await this.showNativeDialog((owner) =>
          owner ? dialog.showOpenDialog(owner, options) : dialog.showOpenDialog(options)
        );
        const path = result.canceled ? null : (result.filePaths[0] ?? null);
        if (path && this.folderGrants)
          await this.folderGrants.remember(path, result.bookmarks?.[0]);
        return path;
      },
      hostInfo: {
        userTerminals: process.platform === 'darwin' || process.platform === 'win32',
        appVersion: app.getVersion(),
        platform,
        arch: process.arch,
        packaged: app.isPackaged,
        protocol: HOST_PROTOCOL_VERSION
      },
      platform,
      log: (event, detail) => this.log(event, detail)
    });
    if (this.quitting) {
      await control.close();
      return;
    }
    this.control = control;

    this.config = await prepareDesktopConfig({
      layout: this.layout,
      templateText: this.args.acceptance
        ? templateText.replace(
            'cookieName: keeco_desktop',
            `cookieName: keeco_desktop_acceptance_${createHash('sha256').update(this.args.dataRoot!).digest('hex').slice(0, 16)}`
          )
        : templateText,
      platform
    });
    this.origin = this.config.origin;
    this.log('host_prepared', this.config.created ? 'config_created' : 'config_existing');
  }

  private async startBackend(): Promise<void> {
    const layout = this.requireLayout();
    const config = this.requireConfig();
    const control = this.control;
    if (control === null)
      throw new DesktopBootstrapError('desktop_start_failed', 'Host control is not running.');

    const platform = process.platform;
    const runtimeRoot = this.resolveRuntimeRoot();
    // The managed backend is the personal-local entry, never the PostgreSQL
    // ingress (`index.js`): the ingress refuses a personal config outright
    // (persistent identity storage is required) and would never mount the
    // SQLite owner. One entry, one composition.
    // Packaged layout prefers the esbuild bundle (one file instead of the
    // whole workspace dist tree); the tsc entry stays as the fallback so an
    // install built before the bundle existed still boots. The bundle sits in
    // the same dist directory as the tsc entry, so every moduleDir-anchored
    // asset path in the backend keeps its meaning. The dev workspace keeps
    // the tsc entry unchanged.
    const packagedDist = app.isPackaged
      ? join(process.resourcesPath, 'backend', 'apps', 'api', 'dist')
      : null;
    const bundledEntry =
      packagedDist !== null && existsSync(join(packagedDist, 'local-entry-bundle.js'))
        ? join(packagedDist, 'local-entry-bundle.js')
        : app.isPackaged
          ? join(packagedDist!, 'local-entry.js')
          : join(runtimeRoot, 'apps', 'api', 'dist', 'local-entry.js');
    const backendEntry = this.args.backendEntry ?? bundledEntry;
    if (!existsSync(backendEntry)) {
      throw new DesktopBootstrapError(
        'desktop_backend_missing',
        'The bundled personal-local backend entrypoint (local-entry.js) was not found. Build the server before launching the desktop host.'
      );
    }

    const nodeBinary = this.args.nodeBinary ?? this.defaultNodeBinary();
    if (nodeBinary === null || (isAbsolute(nodeBinary) && !existsSync(nodeBinary))) {
      throw new DesktopBootstrapError(
        'desktop_node_runtime_missing',
        'A packaged Node 24 runtime was not found. Pass --node-binary or build the desktop bundle.'
      );
    }

    const env = buildBackendEnvironment({
      platform,
      homeDir: layout.data,
      tmpDir: layout.tmp,
      extra: installedBrowserEnvironment(bundledEntry),
      ...(platform === 'win32' ? { systemRoot: this.windowsSystemRoot() } : {})
    });

    // Adaptive startup budget: explicit --startup-timeout-ms always wins; a
    // fresh data directory or a low-disk data volume gets the extended
    // budget, everything else the baseline.
    this.startupTimeoutMs = resolveStartupTimeoutMs({
      explicitMs: this.args.startupTimeoutMs,
      createdDataRoot: this.config?.created ?? false,
      lowDisk: await this.isDataVolumeLow()
    });

    this.supervisor = new BackendSupervisor({
      nodeBinary,
      entry: backendEntry,
      // Startup protocol (frozen with A01): the config file is the only
      // source of the data root and port — `personal.dataRoot` / `server.port`
      // are rendered into it before launch, so nothing is passed twice. Host
      // control is the one channel that must travel on argv (paths only).
      args: [
        '--config',
        config.configPath,
        '--host-control',
        control.socketPath,
        '--host-control-handshake',
        control.noncePath
      ],
      cwd: runtimeRoot,
      env,
      port: config.port,
      logFile: layout.logPath,
      startupTimeoutMs: this.startupTimeoutMs,
      drainTimeoutMs: this.args.drainTimeoutMs ?? DRAIN_TIMEOUT_MS,
      maxRestarts: MAX_BACKEND_RESTARTS,
      onStatus: () => this.publishStatus(),
      onStartupStage: (stage, progress) => void this.showStartupStage(stage, progress),
      log: (event, detail) => this.log(event, detail)
    });

    await this.supervisor.start();
  }

  /** Mirrors @keeco/storage's personal capacity warning on the data volume. */
  private async isDataVolumeLow(): Promise<boolean> {
    const root = this.activeRoot || this.defaultRoot;
    if (!root) return false;
    try {
      const volume = await statfs(root);
      return (
        volume.bsize * volume.bavail < LOW_DISK_FREE_BYTES ||
        volume.bavail / volume.blocks < LOW_DISK_FREE_RATIO
      );
    } catch {
      // Unknown volume geometry must not silently double the timeout.
      return false;
    }
  }

  private defaultNodeBinary(): string | null {
    if (app.isPackaged) {
      return join(
        process.resourcesPath,
        'node',
        process.platform === 'win32' ? 'node.exe' : join('bin', 'node')
      );
    }
    return this.args.nodeBinary;
  }

  private resolveRuntimeRoot(): string {
    if (app.isPackaged) return process.resourcesPath;
    const appPath = app.getAppPath();
    const parent = join(appPath, '..');
    const candidate = join(parent, '..');
    if (existsSync(join(candidate, 'apps', 'api'))) return candidate;
    if (existsSync(join(parent, 'apps', 'api'))) return parent;
    return appPath;
  }

  private windowsSystemRoot(): string {
    for (const candidate of ['C:\\Windows', 'D:\\Windows']) {
      if (existsSync(candidate)) return candidate;
    }
    throw new DesktopBootstrapError(
      'desktop_system_root_unknown',
      'Could not locate the Windows system directory for the managed process environment.'
    );
  }

  /* ---------------------------------------------------------------------- */
  /* Window, tray, menu                                                      */
  /* ---------------------------------------------------------------------- */

  private createWindow(): BrowserWindow {
    const icon = windowIconPath();
    const window = new BrowserWindow({
      width: 1280,
      height: 860,
      minWidth: 960,
      minHeight: 640,
      show: false,
      ...(icon ? { icon } : {}),
      backgroundColor: nativeTheme.shouldUseDarkColors
        ? darkStartupBackground
        : lightStartupBackground,
      title: APP_NAME,
      webPreferences: {
        preload: join(HERE, 'preload.cjs'),
        contextIsolation: true,
        sandbox: true,
        nodeIntegration: false,
        nodeIntegrationInWorker: false,
        // Active recording temporarily lifts throttling through its trusted capture lease.
        backgroundThrottling: true,
        webviewTag: true,
        spellcheck: false,
        webSecurity: true,
        allowRunningInsecureContent: false
      }
    });
    this.window = window;
    window.webContents.on('did-attach-webview', (_event, contents) =>
      this.nativeBrowser.attachGuest(contents)
    );
    window.on('show', () => this.publishWindowActivity(true));
    window.on('hide', () => this.publishWindowActivity(false));
    window.on('minimize', () => this.publishWindowActivity(false));
    window.on('restore', () => this.publishWindowActivity(true));
    let navigation = 0;

    window.on('hide', () => this.nativeBrowser.hideAll());
    window.webContents.on('render-process-gone', () => this.nativeBrowser.hideAll());
    window.webContents.on('did-start-navigation', (_event, _url, inPlace, mainFrame) => {
      if (mainFrame && !inPlace) {
        this.nativeBrowser.hideAll();
        navigation++;
        this.localFiles?.close();
        this.cancelRendererExitConfirmation?.();
        this.cancelRendererExitConfirmation = null;
        this.setMenuReady(false);
      }
    });
    window.webContents.on('did-navigate', () => {
      this.windowActivityTracker.reset();
    });
    window.webContents.on('render-process-gone', () => {
      this.windowActivityTracker.reset();
      this.localFiles?.close();
      this.setMenuReady(false);
    });

    window.on('close', (event) => {
      if (this.quitting) return;
      if (this.tray !== null) {
        event.preventDefault();
        window.hide();
        this.publishWindowActivity(false);
        this.publishStatus();
      }
    });
    window.on('closed', () => {
      this.windowActivityTracker.reset();
      this.localFiles?.close();
      this.cancelRendererExitConfirmation?.();
      this.cancelRendererExitConfirmation = null;
      this.window = null;
      if (!this.quitting) this.requestQuit('main-window-closed');
    });
    window.webContents.on('render-process-gone', (_event, details) => {
      this.cancelRendererExitConfirmation?.();
      this.cancelRendererExitConfirmation = null;
      if (this.quitting || this.window !== window || window.isDestroyed()) return;
      if (details.reason === 'clean-exit') {
        this.cancelRendererExitConfirmation = confirmMissingRenderer(
          () => {
            const destroyed = window.isDestroyed() || window.webContents.isDestroyed();
            return {
              currentWindow: this.window === window,
              destroyed,
              quitting: this.quitting,
              navigation,
              loading: !destroyed && window.webContents.isLoadingMainFrame(),
              processId: destroyed ? 0 : window.webContents.getOSProcessId()
            };
          },
          (stillMissing) => {
            this.log('renderer_missing_after_clean_exit');
            void this.recoverRenderer(window, 'renderer-missing', stillMissing);
          }
        );
        return;
      }
      void this.recoverRenderer(window, details.reason);
    });
    window.webContents.on('did-fail-load', (_event, code, description, url, isMainFrame) => {
      if (!isMainFrame || this.quitting || code === -3) return;
      this.log('renderer_load_failed', String(code));
      void this.showRecoveryFailure(window, desktopText('界面加载失败', this.language));
      void description;
      void url;
    });

    return window;
  }

  private async recoverRenderer(
    window: BrowserWindow,
    reason: string,
    stillMissing?: () => boolean
  ): Promise<void> {
    const canRecover = () =>
      this.window === window &&
      !window.isDestroyed() &&
      !this.quitting &&
      (!stillMissing || stillMissing());
    if (!canRecover()) return;
    const action = this.rendererRecovery.onFailure(reason);
    if (action.kind === 'ignore') return;
    if (this.rendererRecoveryTimer) clearTimeout(this.rendererRecoveryTimer);
    this.log('renderer_recovery', action.kind);
    if (action.kind === 'reload') {
      this.rendererRecoveryTimer = setTimeout(() => {
        this.rendererRecoveryTimer = null;
        if (canRecover()) window.reload();
      }, action.delayMs);
      return;
    }
    if (action.kind === 'restart') {
      try {
        // Persist before relaunch so a new process cannot repeat the same loop.
        await writeJsonAtomically(
          this.rendererRecoveryPath,
          { lastRestartAt: Date.now() },
          process.platform
        );
        if (!canRecover()) return;
        this.relaunchRequested = true;
        this.requestQuit('renderer-recovery');
        return;
      } catch {
        this.log('renderer_recovery_state_unavailable');
      }
    }
    if (canRecover())
      await this.showRecoveryFailure(window, desktopText('界面无法自动恢复', this.language));
  }

  private async showRecoveryFailure(window: BrowserWindow, message: string): Promise<void> {
    if (this.recoveryDialogOpen || this.quitting || window.isDestroyed()) return;
    this.recoveryDialogOpen = true;
    try {
      const choice = await dialog.showMessageBox(window, {
        type: 'error',
        message,
        detail: desktopText(
          '自动恢复已停止。可以重启应用，或退出后检查安装和本地日志。已保存的数据和可恢复草稿会保留。',
          this.language
        ),
        buttons: [
          desktopText('暂不处理', this.language),
          desktopText('重新启动', this.language),
          desktopText('退出', this.language)
        ],
        defaultId: 0,
        cancelId: 0
      });
      if (choice.response === 1) {
        this.relaunchRequested = true;
        this.requestQuit('renderer-manual-restart');
      } else if (choice.response === 2) this.requestQuit('renderer-failure-quit');
    } finally {
      this.recoveryDialogOpen = false;
    }
  }

  private createTray(): void {
    if (this.args.noTray) {
      this.trayReason = 'disabled_by_launch_option';
      return;
    }
    try {
      const icon = loadTrayIcon();
      if (icon.isEmpty()) this.log('tray_icon_missing');
      const tray = new Tray(icon);
      tray.setToolTip(APP_NAME);
      tray.on('click', () => {
        this.show();
      });
      tray.setContextMenu(
        Menu.buildFromTemplate([
          { label: desktopText('显示 KeeCo', this.language), click: () => this.show() },
          { type: 'separator' },
          { label: desktopText('退出', this.language), click: () => this.requestQuit('tray-quit') }
        ])
      );
      this.tray = tray;
    } catch (error) {
      this.trayReason = 'tray_unavailable';
      this.log('tray_unavailable', error instanceof Error ? error.name : 'unknown');
    }
  }

  private installMenu(): void {
    app.setAboutPanelOptions({
      applicationName: APP_NAME,
      applicationVersion: app.getVersion()
    });
    Menu.setApplicationMenu(
      Menu.buildFromTemplate(
        applicationMenu({
          language: this.language,
          platform: process.platform,
          packaged: app.isPackaged,
          navigate: (path) => {
            const window = this.window;
            if (!window || window.isDestroyed() || this.quitting) return;
            this.show();
            window.webContents.send(HOST_IPC.navigate, path);
          },
          show: () => this.show(),
          checkUpdate: () => void this.checkUpdateFromMenu(),
          openBrowser: () => void this.openInBrowser(),
          quit: () => this.requestQuit('menu-quit')
        })
      )
    );
  }

  private async openInBrowser(): Promise<void> {
    const t = (source: string) => desktopText(source, this.language);
    try {
      if (!this.origin || this.quitting) return;
      await shell.openExternal(this.origin);
    } catch {
      await this.showNativeMessageBox({
        type: 'warning',
        message: t('操作未完成，请确认本机服务可用后重试。')
      });
    }
  }

  /** Native dialogs route through a hidden owner when the host is windowless;
   * see native-dialog-presenter.ts for the lifecycle and why it never destroys.
   *
   * Why an owner window rather than `app.focus({ steal: true })` (#506's other
   * suggestion): focus-stealing only asks the OS to activate our process, and
   * Windows' foreground lock can deny that request — the same restriction that
   * stranded the dialog to begin with. A modal dialog shown against an owner
   * window is drawn in that owner's z-order regardless of whether the process
   * is foreground, so it does not depend on the steal being granted. */
  private readonly nativeDialogs = new NativeDialogPresenter<BrowserWindow>({
    mainWindow: () => this.window,
    createOwner: () => this.dialogOwnerWindow()
  });

  private showNativeDialog<T>(show: (owner: BrowserWindow | undefined) => Promise<T>): Promise<T> {
    return this.nativeDialogs.show(show);
  }

  private dialogOwnerWindow(): BrowserWindow {
    // Invisible to the user: fully transparent, shadowless and 1×1, so it never
    // paints a pixel on screen. It stays focusable because `focus()` is what
    // lifts the dialog into its z-order. Explicit webPreferences keep it the
    // same hardened surface as every other window.
    return new BrowserWindow({
      show: false,
      skipTaskbar: true,
      frame: false,
      transparent: true,
      hasShadow: false,
      opacity: 0,
      // A normal owned window can still fall behind the browser when Windows
      // denies foreground activation. Keep this invisible owner topmost so its
      // native modal dialog stays above the browser for the pending request.
      alwaysOnTop: true,
      focusable: true,
      width: 1,
      height: 1,
      webPreferences: {
        contextIsolation: true,
        sandbox: true,
        nodeIntegration: false,
        nodeIntegrationInWorker: false,
        webviewTag: false,
        webSecurity: true,
        devTools: false
      }
    });
  }

  private async showNativeMessageBox(options: MessageBoxOptions) {
    return this.showNativeDialog((owner) =>
      owner ? dialog.showMessageBox(owner, options) : dialog.showMessageBox(options)
    );
  }

  private checkingUpdateFromMenu = false;

  private async checkUpdateFromMenu(): Promise<void> {
    if (this.checkingUpdateFromMenu || this.quitting) return;
    this.checkingUpdateFromMenu = true;
    try {
      const state = await this.updates?.check();
      if (this.quitting) return;
      const action =
        state?.phase === 'available'
          ? 'download'
          : state?.phase === 'downloaded'
            ? 'install'
            : null;
      const message =
        state?.phase === 'available'
          ? desktopText('发现新版本 {{v0}}', this.language, { v0: state.version })
          : state?.phase === 'downloaded'
            ? desktopText('新版本 {{v0}} 已下载', this.language, { v0: state.version })
            : state?.phase === 'idle'
              ? desktopText('当前已是最新版本', this.language)
              : state?.phase === 'disabled'
                ? desktopText(
                    state.error === 'update_managed_by_apple'
                      ? '请通过 TestFlight 或 App Store 更新此应用。'
                      : state.error === 'update_development_build'
                        ? '开发环境使用工作区代码'
                        : '此安装包未配置更新通道。',
                    this.language
                  )
                : state?.phase === 'downloading'
                  ? desktopText('正在下载 {{v0}}%', this.language, {
                      v0: Math.floor(state.percent)
                    })
                  : state?.phase === 'checking'
                    ? desktopText('正在检查更新，请稍后重试', this.language)
                    : state?.phase === 'installing'
                      ? desktopText('正在安装更新', this.language)
                      : desktopText('检查更新失败，请稍后重试', this.language);
      const result = await dialog.showMessageBox({
        type: state?.phase === 'error' ? 'warning' : 'info',
        title: desktopText('KeeCo 更新', this.language),
        message,
        detail:
          action === 'download' && state?.mode === 'manual'
            ? desktopText('下载完成后，打开安装包完成更新。', this.language)
            : action === 'install'
              ? desktopText('请先保存当前工作。', this.language)
              : desktopText('当前版本 {{v0}}', this.language, { v0: app.getVersion() }),
        buttons: action
          ? [
              action === 'download'
                ? desktopText('下载更新', this.language)
                : desktopText('重启更新', this.language),
              desktopText('稍后', this.language)
            ]
          : [desktopText('好', this.language)],
        defaultId: 0,
        cancelId: action ? 1 : 0
      });
      if (action && result.response === 0 && !this.quitting) {
        const next = await this.updates?.[action]();
        if (next?.phase === 'error')
          await dialog.showMessageBox({
            type: 'warning',
            message: desktopText('更新操作未完成，请重试。', this.language)
          });
      }
    } finally {
      this.checkingUpdateFromMenu = false;
    }
  }

  private flushAgendaNavigation(): void {
    const window = this.window;
    if (
      !this.navigationReady ||
      !this.pendingAgendaEvent ||
      !window ||
      window.isDestroyed() ||
      this.quitting
    )
      return;
    const eventId = this.pendingAgendaEvent;
    this.pendingAgendaEvent = null;
    window.webContents.send(
      HOST_IPC.navigate,
      `/session/agenda?event=${encodeURIComponent(eventId)}`
    );
  }

  private setMenuReady(ready: boolean): void {
    this.navigationReady = ready;
    this.flushAgendaNavigation();
    this.flushConnectionLink();
    for (const item of Menu.getApplicationMenu()?.items ?? []) {
      for (const child of item.submenu?.items ?? []) {
        if (child.id?.startsWith('navigate:')) child.enabled = ready;
      }
    }
  }

  /** Backend startup stage → progress-ring page stage + i/n payload. */
  private async showStartupStage(
    stage: LocalHostStartupStage | DesktopStartupStage,
    progress?: LocalHostStartupProgress
  ): Promise<void> {
    const { window, startupUrl } = this;
    if (!window || this.quitting || window.isDestroyed() || !startupUrl) return;
    const pageStage: DesktopStartupStage = pageStageForBackendStage(stage);
    const contents = window.webContents;
    if (contents.getURL() !== startupUrl) return;
    await contents
      .executeJavaScript(startupStageScript(startupUrl, pageStage, this.language, progress), true)
      .catch(() => undefined);
  }

  /**
   * Close-out sweep: drive the ring to a painted 100% before the client URL
   * replaces the startup page, so the bar never freezes at the interface
   * floor. The race bounds the sweep so a wedged page cannot delay startup.
   */
  private async completeStartupRing(): Promise<void> {
    const { window, startupUrl } = this;
    if (!window || this.quitting || window.isDestroyed() || !startupUrl) return;
    const contents = window.webContents;
    if (contents.getURL() !== startupUrl) return;
    await Promise.race([
      contents
        .executeJavaScript(startupCompleteScript(startupUrl, this.language), true)
        .catch(() => undefined),
      new Promise<void>((resolve) => {
        const timer = setTimeout(resolve, 1_500);
        timer.unref?.();
      })
    ]);
  }

  /** Carries elapsed/waiting updates to the page once per second while it shows. */
  private startRingTicker(): void {
    this.stopRingTicker();
    this.ringTicker = setInterval(() => {
      const { window, startupUrl } = this;
      if (!window || !startupUrl || this.quitting || window.isDestroyed()) return;
      const contents = window.webContents;
      if (contents.getURL() !== startupUrl) return;
      void contents
        .executeJavaScript(
          ringTickScript(
            startupUrl,
            Date.now() - this.pageStartedAtMs,
            this.startupTimeoutMs,
            this.language
          ),
          true
        )
        .catch(() => undefined);
    }, 1000);
    // Never hold the host open for an animation timer.
    this.ringTicker.unref?.();
  }

  private stopRingTicker(): void {
    if (this.ringTicker !== null) {
      clearInterval(this.ringTicker);
      this.ringTicker = null;
    }
  }

  private async loadRenderer(reveal = true): Promise<void> {
    if (this.quitting) return;
    const window = this.window;
    const origin = this.origin;
    if (window === null || origin === null)
      throw new DesktopBootstrapError('desktop_start_failed', 'No window.');
    // A ready backend is not the same as a renderable one: the personal-local
    // entry answers a JSON 404 on `/` until it serves the built client. Loading
    // that into the window looks like a crash, so the host reports the real
    // cause instead of showing an error document as the app.
    const contentType = await this.probeRenderer(origin);
    if (this.quitting || window.isDestroyed()) return;
    if (!contentType.startsWith('text/html')) {
      throw new DesktopBootstrapError(
        'desktop_renderer_missing',
        'The local backend is running but does not serve the built web client. Build the client (npm run build:client) and make sure the personal-local entry serves dist/client on the same origin.'
      );
    }
    await window.loadURL(`${origin}/`);
    if (!reveal || this.quitting || window.isDestroyed()) return;
    window.show();
    window.focus();
  }

  /** Content type of the renderer entry, or '' when the probe cannot answer. */
  private async probeRenderer(origin: string): Promise<string> {
    try {
      const response = await fetch(`${origin}/`, {
        redirect: 'manual',
        signal: AbortSignal.timeout(5_000)
      });
      return response.headers.get('content-type') ?? '';
    } catch {
      return '';
    }
  }

  private reportFatal(error: unknown): void {
    // A pending navigation can reject while normal shutdown destroys the window.
    // Do not create a new error window after the user has already quit.
    if (this.quitting) return;
    const code =
      error instanceof DesktopBootstrapError
        ? error.code
        : error instanceof Error && /^[a-z0-9_]+$/u.test(error.message)
          ? error.message
          : 'desktop_start_failed';
    const diagnostic = startupDiagnostic(code, this.language);
    let message = `${diagnostic.message}${this.language === 'en-US' ? '. ' : '。'}${diagnostic.action}`;
    let details: string[] = [];
    if (code === 'backend_start_timeout') {
      // Real attribution: the stage the backend last reported, how long the
      // host actually waited, and where the log lives (startupTimeoutCopy).
      const detail = this.supervisor?.startupTimeoutDetail();
      const stageLabel =
        detail?.stage !== undefined && detail.stage !== null
          ? startupStageLabel(pageStageForBackendStage(detail.stage), this.language)
          : null;
      const copy = startupTimeoutCopy(
        {
          stage: stageLabel,
          waitedMs: detail?.waitedMs ?? 0,
          logPath: this.layout?.logPath ?? null,
          timeoutMs: this.startupTimeoutMs
        },
        this.language
      );
      message = copy.message;
      details = copy.details;
    }
    this.setMenuReady(false);
    this.fatalError = { code: diagnostic.code, message };
    this.log('host_fatal', diagnostic.code);
    this.publishStatus();
    if (this.args.devBrowser && !this.args.withDesktopWindow) {
      console.error(message);
      this.requestQuit('browser-start-failed');
    } else this.createFatalWindow(diagnostic.code, message, details);
  }

  /** Bootstrap failure surface: opaque origin, no preload, no bridge. */
  private createFatalWindow(code: string, message: string, details: string[] = []): void {
    if (this.window !== null && !this.window.isDestroyed()) {
      void this.window.loadURL(fatalPageUrl(code, message, this.language, details));
      this.window.show();
      return;
    }
    const icon = windowIconPath();
    const window = new BrowserWindow({
      width: 720,
      height: 460,
      show: false,
      ...(icon ? { icon } : {}),
      backgroundColor: nativeTheme.shouldUseDarkColors
        ? darkStartupBackground
        : lightStartupBackground,
      title: desktopText('{{v0}} — 启动失败', this.language, { v0: APP_NAME }),
      webPreferences: {
        contextIsolation: true,
        sandbox: true,
        nodeIntegration: false,
        webviewTag: false
      }
    });
    this.window = window;
    window.webContents.on('did-attach-webview', (_event, contents) =>
      this.nativeBrowser.attachGuest(contents)
    );
    window.on('closed', () => {
      this.window = null;
    });
    void window
      .loadURL(fatalPageUrl(code, message, this.language, details))
      .then(() => window.show());
  }

  /* ---------------------------------------------------------------------- */
  /* IPC                                                                     */
  /* ---------------------------------------------------------------------- */

  private isAppHidden(): boolean {
    return process.platform === 'darwin' && app.isHidden();
  }

  private clearHiddenSyncTimer(): void {
    if (!this.hiddenSyncTimer) return;
    clearImmediate(this.hiddenSyncTimer);
    this.hiddenSyncTimer = null;
  }

  private scheduleAppVisibilitySync(): void {
    this.publishWindowActivity();
    this.clearHiddenSyncTimer();
    // AppKit can flip NSApp.isHidden on the tick after did-resign-active.
    this.hiddenSyncTimer = setImmediate(() => {
      this.hiddenSyncTimer = null;
      this.publishWindowActivity();
    });
  }

  private clearReminderLease(): void {
    if (this.reminderLease) {
      clearInterval(this.reminderLease);
      this.reminderLease = null;
    }
  }

  private clearReminderLockExpiryTimer(): void {
    if (this.reminderLockExpiryTimer !== null) {
      clearTimeout(this.reminderLockExpiryTimer);
      this.reminderLockExpiryTimer = null;
    }
  }

  private scheduleReminderLockExpiry(): void {
    this.clearReminderLockExpiryTimer();
    if (this.quitting) return;
    const delayMs = this.agendaNotifications?.nextExpiryDelayMs?.();
    if (delayMs === null || delayMs === undefined) return;
    this.reminderLockExpiryTimer = setTimeout(() => {
      this.reminderLockExpiryTimer = null;
      this.agendaNotifications?.expire();
      if (this.powerPause.isPaused() && !this.quitting) this.scheduleReminderLockExpiry();
    }, delayMs + 50);
    this.reminderLockExpiryTimer.unref();
  }

  private startReminderLease(): void {
    if (this.powerPause.isPaused() || this.quitting) return;
    this.clearReminderLockExpiryTimer();
    if (!this.reminderLease && this.agendaNotifications) {
      const reminders = this.agendaNotifications;
      this.reminderLease = setInterval(() => reminders.expire(), 10_000);
      this.reminderLease.unref();
    }
  }

  private handlePowerPauseChanged(paused: boolean): void {
    if (paused) {
      this.clearReminderLease();
      this.scheduleReminderLockExpiry();
      this.clearCacheMaintenanceTimer();
      this.publishWindowActivity(undefined, true);
      return;
    }
    if (this.quitting) return;
    this.clearReminderLockExpiryTimer();
    this.agendaNotifications?.expire();
    this.startReminderLease();
    this.runCacheMaintenanceOnResumeOrRecovery();
    this.publishWindowActivity();
  }

  private clearCacheMaintenanceTimer(): void {
    if (this.cacheTimer !== null) clearTimeout(this.cacheTimer);
    this.cacheTimer = null;
  }

  private scheduleCacheMaintenance(
    delayMs = CACHE_MAINTENANCE_INTERVAL_MS,
    deadlineAtMs = Date.now() + delayMs
  ): void {
    this.clearCacheMaintenanceTimer();
    this.nextCacheMaintenanceAtMs = deadlineAtMs;
    if (this.quitting || this.powerPause.isPaused()) return;
    this.cacheTimer = setTimeout(
      () => {
        this.cacheTimer = null;
        if (this.quitting || this.powerPause.isPaused() || powerMonitor.isOnBatteryPower()) {
          this.deferredCacheMaintenance = true;
          this.scheduleCacheMaintenance();
          return;
        }
        this.runCacheMaintenance();
      },
      Math.max(0, delayMs)
    );
    this.cacheTimer.unref();
  }

  private runCacheMaintenance(): void {
    this.deferredCacheMaintenance = false;
    this.scheduleCacheMaintenance();
    void this.caches?.enforce().catch(() => undefined);
  }

  private runCacheMaintenanceOnResumeOrRecovery(): void {
    if (this.quitting || this.powerPause.isPaused()) return;
    const now = Date.now();
    const overdue = this.nextCacheMaintenanceAtMs > 0 && now >= this.nextCacheMaintenanceAtMs;
    if (!this.deferredCacheMaintenance && !overdue) {
      if (this.cacheTimer === null && this.nextCacheMaintenanceAtMs > now) {
        const remainingMs = Math.min(
          CACHE_MAINTENANCE_INTERVAL_MS,
          this.nextCacheMaintenanceAtMs - now
        );
        this.scheduleCacheMaintenance(remainingMs, now + remainingMs);
      }
      return;
    }
    if (powerMonitor.isOnBatteryPower()) {
      this.deferredCacheMaintenance = true;
      this.scheduleCacheMaintenance();
      return;
    }
    this.runCacheMaintenance();
  }

  private readWindowActivityInput(
    window: BrowserWindow,
    baseVisible?: boolean
  ): WindowActivityInput {
    return {
      windowVisible: window.isVisible(),
      windowMinimized: window.isMinimized(),
      capturing: !window.webContents.getBackgroundThrottling(),
      appHidden: this.isAppHidden(),
      paused: this.powerPause.isPaused(),
      ...(baseVisible === undefined ? {} : { baseVisible })
    };
  }

  private windowActivity(window: BrowserWindow): WindowActivitySnapshot {
    return computeWindowActivity(this.readWindowActivityInput(window));
  }

  private publishWindowActivity = (baseVisible?: boolean, pauseTransition = false) => {
    const window = this.window;
    if (
      !window ||
      window.isDestroyed() ||
      window.webContents.isDestroyed() ||
      window.webContents.isCrashed()
    )
      return;
    const input = this.readWindowActivityInput(window, baseVisible);
    const next = pauseTransition
      ? this.windowActivityTracker.pauseTransitionEmission(
          input.windowVisible && !input.windowMinimized && !input.appHidden,
          input.capturing
        )
      : this.windowActivityTracker.nextEmission(input);
    if (next !== null) window.webContents.send(HOST_IPC.windowActivityChanged, next);
  };

  private registerIpc(): void {
    const guard = createSenderGuard(
      () => this.window,
      () => this.origin
    );
    registerLocalFiles(
      guard,
      () => this.localFiles,
      () => this.window,
      () => this.language
    );
    const releaseCaptureWakeLocks = installCaptureWakeLocks(
      ipcMain,
      powerSaveBlocker,
      guard,
      this.publishWindowActivity
    );
    app.once('will-quit', releaseCaptureWakeLocks);

    for (const [channel, action] of [
      [HOST_IPC.getUpdate, 'snapshot'],
      [HOST_IPC.checkUpdate, 'check'],
      [HOST_IPC.downloadUpdate, 'download'],
      [HOST_IPC.installUpdate, 'install']
    ] as const) {
      ipcMain.handle(channel, (event: IpcMainInvokeEvent) => {
        this.assertSender(guard(event));
        return this.updates?.[action]();
      });
    }

    ipcMain.handle(HOST_IPC.nativeBrowserPages, (event) => {
      this.assertSender(guard(event));
      return this.nativeBrowser.pages();
    });

    ipcMain.handle(HOST_IPC.nativeBrowserPresent, (event, input: unknown) => {
      this.assertSender(guard(event));
      return this.nativeBrowser.present(input);
    });

    ipcMain.handle(HOST_IPC.getLanguage, (event: IpcMainInvokeEvent) => {
      this.assertSender(guard(event));
      return this.language;
    });
    ipcMain.handle(HOST_IPC.setLanguage, async (event: IpcMainInvokeEvent, language: unknown) => {
      this.assertSender(guard(event));
      if (language !== 'zh-CN' && language !== 'en-US') throw new Error('invalid_language');
      await this.saveSettings({ language });
      this.language = language;
      this.installMenu();
      this.setMenuReady(this.navigationReady);
      this.tray?.setContextMenu(
        Menu.buildFromTemplate([
          { label: desktopText('显示 KeeCo', language), click: () => this.show() },
          { type: 'separator' },
          { label: desktopText('退出', language), click: () => this.requestQuit('tray-quit') }
        ])
      );
    });
    ipcMain.on(HOST_IPC.menuReady, (event, ready: unknown) => {
      if (!guard(event)) return;
      this.setMenuReady(ready === true);
    });

    let performanceSample:
      | { cpuPercent: number; memoryBytes: number; processCount: number; sampledAt: string }
      | undefined;
    let measuredAt = 0;
    ipcMain.handle(HOST_IPC.getWindowActivity, (event: IpcMainInvokeEvent) => {
      this.assertSender(guard(event));
      return this.windowActivity(this.window!);
    });
    ipcMain.handle(HOST_IPC.focusWindow, (event: IpcMainInvokeEvent) => {
      this.assertSender(guard(event));
      if (this.quitting) return;
      this.focus();
      if (process.platform === 'darwin' && !app.isActive()) app.focus({ steal: true });
    });
    ipcMain.handle(HOST_IPC.getPerformance, (event: IpcMainInvokeEvent) => {
      this.assertSender(guard(event));
      if (!performanceSample || Date.now() - measuredAt >= 5000) {
        const metrics = app.getAppMetrics();
        performanceSample = {
          cpuPercent: metrics.reduce((sum, item) => sum + item.cpu.percentCPUUsage, 0),
          memoryBytes: metrics.reduce((sum, item) => sum + item.memory.workingSetSize * 1024, 0),
          processCount: metrics.length,
          sampledAt: new Date().toISOString()
        };
        measuredAt = Date.now();
      }
      return performanceSample;
    });
    ipcMain.handle(HOST_IPC.getCacheStorage, (event: IpcMainInvokeEvent) => {
      this.assertSender(guard(event));
      return this.caches!.read();
    });
    ipcMain.handle(HOST_IPC.clearCaches, (event: IpcMainInvokeEvent) => {
      this.assertSender(guard(event));
      return this.caches!.clear();
    });
    ipcMain.handle(HOST_IPC.getStatus, (event: IpcMainInvokeEvent) => {
      this.assertSender(guard(event));
      return this.lastStatus ?? this.buildStatus();
    });
    ipcMain.handle(
      HOST_IPC.chooseDataRoot,
      async (event: IpcMainInvokeEvent): Promise<DataRootChoice> => {
        this.assertSender(guard(event));
        return this.chooseDataRoot();
      }
    );
    ipcMain.handle(HOST_IPC.revealDataRoot, async (event: IpcMainInvokeEvent) => {
      this.assertSender(guard(event));
      const error = await shell.openPath(this.requireLayout().root);
      return { opened: error === '' };
    });
    ipcMain.handle(
      HOST_IPC.pickFiles,
      async (event: IpcMainInvokeEvent, options: unknown): Promise<ChosenFile[]> => {
        this.assertSender(guard(event));
        return this.pickFiles(isPickFilesOptions(options) ? options : {});
      }
    );
  }

  private assertSender(allowed: boolean): void {
    if (!allowed) {
      throw new Error('host_ipc_denied');
    }
  }

  private async chooseDataRoot(): Promise<DataRootChoice> {
    if (this.args.dataRoot !== null) {
      return { canceled: true, label: null, requiresRestart: false };
    }
    const window = this.window;
    if (window === null) return { canceled: true, label: null, requiresRestart: false };
    const result = await dialog.showOpenDialog(window, {
      title: desktopText('选择 KeeCo 数据目录', this.language),
      securityScopedBookmarks: process.mas === true,
      properties: ['openDirectory', 'createDirectory']
    });
    const chosen = result.filePaths[0];
    if (result.canceled || chosen === undefined) {
      return { canceled: true, label: null, requiresRestart: false };
    }
    await this.folderGrants?.remember(chosen, result.bookmarks?.[0]);
    if (chosen === this.activeRoot) {
      this.pendingDataRoot = null;
      this.publishStatus();
      return {
        canceled: false,
        label: dataRootLabel(chosen, this.homeDir),
        requiresRestart: false
      };
    }
    await this.saveSettings({ dataRoot: chosen });
    this.pendingDataRoot = chosen;
    this.publishStatus();
    const decision = await dialog.showMessageBox(window, {
      type: 'question',
      buttons: [desktopText('稍后', this.language), desktopText('立即重启', this.language)],
      defaultId: 0,
      cancelId: 0,
      message: desktopText('数据目录已更改', this.language),
      detail: desktopText(
        '新的数据目录将在 KeeCo 重启后生效；当前会话的数据不会被移动或删除。',
        this.language
      )
    });
    if (decision.response === 1) {
      this.relaunchRequested = true;
      this.requestQuit('data-root-restart');
    }
    return {
      canceled: false,
      label: dataRootLabel(chosen, this.homeDir),
      requiresRestart: true
    };
  }

  private async pickFiles(options: PickFilesOptions): Promise<ChosenFile[]> {
    const window = this.window;
    if (window === null) return [];
    const accept = normalizeAccept(options.accept);
    const dialogOptions = {
      title: desktopText('选择要交给 KeeCo 的文件', this.language),
      properties: (options.multiple === true
        ? ['openFile', 'multiSelections']
        : ['openFile']) as Array<'openFile' | 'multiSelections'>,
      ...(accept.length > 0 ? { filters: [{ name: 'Files', extensions: accept }] } : {})
    };
    const result = await dialog.showOpenDialog(window, dialogOptions);
    if (result.canceled) return [];
    const paths = result.filePaths.slice(0, MAX_PICKED_FILES);
    const chosen: ChosenFile[] = [];
    for (const path of paths) {
      const size = await stat(path)
        .then((info) => info.size)
        .catch(() => 0);
      chosen.push({
        token: this.files.add(path),
        name: basename(path),
        size,
        mediaType: mediaTypeFor(path)
      });
    }
    return chosen;
  }

  /* ---------------------------------------------------------------------- */
  /* Status                                                                  */
  /* ---------------------------------------------------------------------- */

  private buildStatus(): DesktopHostStatus {
    const backend: BackendSnapshot =
      this.fatalError !== null
        ? {
            phase: 'failed',
            origin: null,
            pid: null,
            restarts: 0,
            startedAt: null,
            lastError: this.fatalError
          }
        : (this.supervisor?.snapshot() ?? {
            phase: 'starting',
            origin: null,
            pid: null,
            restarts: 0,
            startedAt: null,
            lastError: null
          });
    return {
      version: 1,
      app: {
        version: app.getVersion(),
        platform: process.platform,
        arch: process.arch,
        packaged: app.isPackaged
      },
      backend,
      vault: this.vaultSnapshot,
      dataRoot: {
        label: this.activeRoot === '' ? '—' : dataRootLabel(this.activeRoot, this.homeDir),
        custom: this.dataRootCustom,
        requiresRestart: this.pendingDataRoot !== null && this.pendingDataRoot !== this.activeRoot,
        locked: this.args.dataRoot !== null
      },
      tray: { enabled: this.tray !== null, reason: this.trayReason },
      capabilities: {
        localBackend: backend.phase === 'ready',
        systemAudioCapture: supportsSystemAudio(
          process.platform,
          process.platform === 'darwin' ? process.getSystemVersion() : '',
          app.isPackaged
        ),
        osKeychain: this.vaultSnapshot.state === 'available',
        arbitraryFileSystem: false,
        shellExecution: false,
        backgroundService: false,
        secondCordisRuntime: false
      },
      updatedAt: new Date().toISOString()
    };
  }

  private publishStatus(): void {
    const status = this.buildStatus();
    this.lastStatus = status;
    const window = this.window;
    if (window !== null && !window.isDestroyed()) {
      window.webContents.send(HOST_IPC.statusChanged, status);
    }
    const layout = this.layout;
    if (layout !== null) {
      this.statusWriteChain = this.statusWriteChain
        .then(() => writeJsonAtomically(layout.statusPath, status, process.platform))
        .catch(() => undefined);
    }
  }

  private async refreshVault(): Promise<void> {
    const vault = this.vault;
    if (vault === null) return;
    let snapshot: VaultSnapshot;
    try {
      const status = await vault.status();
      snapshot = {
        state: status.state,
        backend: 'os-keychain',
        platform: process.platform,
        keyCount: status.keyCount,
        reason: status.reason
      };
      if (status.state === 'available' && !(await vault.list()).includes('master')) {
        await vault.get('master', true);
        const refreshed = await vault.status();
        snapshot = {
          state: refreshed.state,
          backend: 'os-keychain',
          platform: process.platform,
          keyCount: refreshed.keyCount,
          reason: refreshed.reason
        };
      }
    } catch (error) {
      snapshot = {
        state: 'unavailable',
        backend: 'os-keychain',
        platform: process.platform,
        keyCount: 0,
        reason: error instanceof VaultError ? error.code : 'host_key_storage_failed'
      };
    }
    this.vaultSnapshot = snapshot;
  }

  /* ---------------------------------------------------------------------- */
  /* Lifecycle                                                               */
  /* ---------------------------------------------------------------------- */

  receiveConnectionLink(args: readonly string[]): void {
    for (const arg of args) {
      const service = readDesktopConnectionLink(arg);
      if (!service) continue;
      this.pendingConnectionLink = desktopConnectionLink(service);
      this.flushConnectionLink();
      break;
    }
  }

  private flushConnectionLink(): void {
    const window = this.window;
    const link = this.pendingConnectionLink;
    if (!this.navigationReady || !link || !window || window.isDestroyed() || this.quitting) return;
    this.pendingConnectionLink = null;
    window.webContents.send(HOST_IPC.navigate, link);
  }

  focus(): void {
    const window = this.window;
    if (window === null || window.isDestroyed()) return;
    if (process.platform === 'darwin') app.show();
    if (window.isMinimized()) window.restore();
    window.show();
    window.focus();
    this.publishWindowActivity(true);
  }

  show(): void {
    this.focus();
  }

  onAllWindowsClosed(): void {
    // No background service survives the last window on any platform: with a
    // tray the window is hidden rather than closed, so reaching this event
    // means the user really closed the UI.
    if (!this.quitting) this.requestQuit('window-closed');
  }

  onBeforeQuit(event: ElectronEvent): void {
    if (this.shutdownComplete) return;
    event.preventDefault();
    void this.shutdown('before-quit');
  }

  requestQuit(reason: string): void {
    if (this.quitting) return;
    this.log('quit_requested', reason);
    void this.shutdown(reason);
  }

  private async closeRenderersForQuit(): Promise<void> {
    const main = this.window;
    const closed = Promise.all(
      [main].map(async (window) => {
        if (!window || window.isDestroyed()) return;
        const contents = window.webContents;
        await Promise.all([
          once(window, 'closed'),
          contents && !contents.isDestroyed() ? once(contents, 'destroyed') : undefined
        ]);
      })
    );

    let closeTimeout: ReturnType<typeof setTimeout> | undefined;
    try {
      if (main !== null && !main.isDestroyed()) {
        // The native quit is already confirmed. Let page handlers flush recovery drafts.
        main.webContents.once('will-prevent-unload', (event) => event.preventDefault());
        closeTimeout = setTimeout(() => {
          if (!main.isDestroyed()) main.destroy();
        }, RENDERER_QUIT_TIMEOUT_MS);
        main.close();
      }
      await closed;
    } finally {
      clearTimeout(closeTimeout);
    }
  }

  private async shutdown(reason: string): Promise<void> {
    if (this.shutdownPromise !== null) return this.shutdownPromise;
    this.updates?.stop();
    this.quitting = true;
    this.clearCacheMaintenanceTimer();
    this.clearHiddenSyncTimer();
    this.clearReminderLease();
    this.clearReminderLockExpiryTimer();
    this.cancelRendererExitConfirmation?.();
    this.cancelRendererExitConfirmation = null;
    if (this.rendererRecoveryTimer) clearTimeout(this.rendererRecoveryTimer);
    this.rendererRecoveryTimer = null;
    this.log('shutdown_begin', reason);
    this.shutdownPromise = (async () => {
      const watchdog = setTimeout(() => {
        this.log('shutdown_watchdog');
        this.exitCode = 1;
        app.exit(1);
      }, DRAIN_TIMEOUT_MS + 10_000);
      watchdog.unref?.();

      // Wait for both the native windows and their request sources to close.
      await this.closeRenderersForQuit();

      let clean = true;
      if (this.supervisor !== null) {
        const report: BackendExitReport = await this.supervisor.drain().catch(() => ({
          clean: false,
          code: null,
          signal: null
        }));
        clean = report.clean;
        if (!report.clean) this.exitCode = 1;
      }
      if (this.control !== null) {
        await this.control.close().catch(() => undefined);
        this.control = null;
      }
      await this.folderGrants?.close();
      this.publishStatus();
      await this.statusWriteChain.catch(() => undefined);
      this.shutdownComplete = true;
      this.log('shutdown_complete', clean ? 'clean' : 'unclean');
      // The workspace watcher owns development restarts; relaunching here would
      // race it and leave an unmanaged desktop process outside hot reload.
      if (this.relaunchRequested && app.isPackaged) app.relaunch();
      app.exit(this.exitCode);
    })();
    return this.shutdownPromise;
  }

  /* ---------------------------------------------------------------------- */
  /* Helpers                                                                 */
  /* ---------------------------------------------------------------------- */

  private requireLayout(): DesktopLayout {
    if (this.layout === null) throw new Error('desktop_layout_missing');
    return this.layout;
  }

  private requireConfig(): PreparedDesktopConfig {
    if (this.config === null) throw new Error('desktop_config_missing');
    return this.config;
  }

  private log(event: string, detail?: string): void {
    // Fixed event names and machine codes only: no payloads, paths or keys.
    console.log(`[desktop-host] ${event}${detail === undefined ? '' : ` ${detail}`}`);
  }
}

function isPickFilesOptions(value: unknown): value is PickFilesOptions {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return false;
  const record = value as Record<string, unknown>;
  if (record['multiple'] !== undefined && typeof record['multiple'] !== 'boolean') return false;
  const accept = record['accept'];
  if (accept !== undefined) {
    if (!Array.isArray(accept) || accept.length > 16) return false;
    for (const entry of accept) {
      if (typeof entry !== 'string' || !/^[A-Za-z0-9]{1,10}$/u.test(entry)) return false;
    }
  }
  return true;
}

function normalizeAccept(accept: string[] | undefined): string[] {
  if (accept === undefined) return [];
  return accept.filter((entry) => /^[A-Za-z0-9]{1,10}$/u.test(entry)).slice(0, 16);
}

const MEDIA_TYPES: Readonly<Record<string, string>> = {
  '.pdf': 'application/pdf',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.gif': 'image/gif',
  '.webp': 'image/webp',
  '.txt': 'text/plain',
  '.md': 'text/markdown',
  '.json': 'application/json',
  '.csv': 'text/csv',
  '.docx': 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  '.xlsx': 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  '.pptx': 'application/vnd.openxmlformats-officedocument.presentationml.presentation'
};

function mediaTypeFor(path: string): string | null {
  return MEDIA_TYPES[extname(path).toLowerCase()] ?? null;
}

// Bootstrap last: class declarations above must be initialized before the
// single-instance lock decides whether to construct the host.
if (!app.requestSingleInstanceLock()) {
  app.quit();
} else {
  const host = new DesktopHost(launchArgs);
  host.receiveConnectionLink(process.argv.slice(1));
  app.on('second-instance', (_event, argv) => {
    host.receiveConnectionLink(argv);
    host.focus();
  });
  app.on('open-url', (event, url) => {
    if (!readDesktopConnectionLink(url)) return;
    event.preventDefault();
    host.receiveConnectionLink([url]);
    host.focus();
  });
  if (app.isPackaged && !launchArgs.acceptance && process.platform === 'win32')
    app.setAsDefaultProtocolClient(desktopConnectionProtocol);
  app.on('activate', () => host.show());
  app.on('window-all-closed', () => host.onAllWindowsClosed());
  app.on('before-quit', (event) => host.onBeforeQuit(event));
  process.on('SIGTERM', () => host.requestQuit('sigterm'));
  process.on('SIGINT', () => host.requestQuit('sigint'));
  void host.start();
}
