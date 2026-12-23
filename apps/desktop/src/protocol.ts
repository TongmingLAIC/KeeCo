import type { DesktopLocalFiles } from '@keeco/contracts';
/**
 * Contracts shared by the Electron main process, the preload bridge and the
 * renderer's typed `window.keecoHost` surface, plus the private host-control
 * line protocol used between the main process and the managed backend.
 *
 * This module must stay free of `node:*`, Electron and DOM imports: the
 * preload bundle and browser code both compile it. Keep it a leaf.
 */

export const HOST_PROTOCOL_VERSION = 1 as const;

/** IPC channels the renderer is allowed to use. Nothing else is registered. */
export const HOST_IPC = {
  startupAction: 'keeco-host:startup-action',
  startupProgress: 'keeco-host:startup-progress',
  setStartupDark: 'keeco-host:set-startup-dark',
  nativeBrowserPages: 'keeco-host:native-browser-pages',
  nativeBrowserPagesChanged: 'keeco-host:native-browser-pages-changed',
  nativeBrowserPresent: 'keeco-host:native-browser-present',
  acquireCaptureWakeLock: 'keeco-host:acquire-capture-wake-lock',
  releaseCaptureWakeLock: 'keeco-host:release-capture-wake-lock',
  getLanguage: 'keeco-host:get-language',
  setLanguage: 'keeco-host:set-language',
  getUpdate: 'keeco-host:get-update',
  checkUpdate: 'keeco-host:check-update',
  downloadUpdate: 'keeco-host:download-update',
  installUpdate: 'keeco-host:install-update',
  updateChanged: 'keeco-host:update-changed',
  getStatus: 'keeco-host:get-status',
  getPerformance: 'keeco-host:get-performance',
  getWindowActivity: 'keeco-host:get-window-activity',
  focusWindow: 'keeco-host:focus-window',
  setCompanion: 'keeco-host:set-companion',
  companionIntent: 'keeco-host:companion-intent',
  windowActivityChanged: 'keeco-host:window-activity-changed',
  getCacheStorage: 'keeco-host:get-cache-storage',
  clearCaches: 'keeco-host:clear-caches',
  statusChanged: 'keeco-host:status-changed',
  navigate: 'keeco-host:navigate',
  menuReady: 'keeco-host:menu-ready',
  chooseDataRoot: 'keeco-host:choose-data-root',
  revealDataRoot: 'keeco-host:reveal-data-root',
  chooseLocalFolder: 'keeco-host:choose-local-folder',
  authorizeOriginal: 'keeco-host:authorize-original',
  listLocalFolder: 'keeco-host:list-local-folder',
  listLocalFolderPage: 'keeco-host:list-local-folder-page',
  trustLocalFolder: 'keeco-host:trust-local-folder',
  openLocalFile: 'keeco-host:open-local-file',
  createLocalFolder: 'keeco-host:create-local-folder',
  revealLocalFolder: 'keeco-host:reveal-local-folder',
  readLocalFile: 'keeco-host:read-local-file',
  closeLocalFolder: 'keeco-host:close-local-folder',
  pickFiles: 'keeco-host:pick-files'
} as const;

export type BackendPhase = 'starting' | 'ready' | 'restarting' | 'stopping' | 'stopped' | 'failed';

export interface DesktopUpdateSnapshot {
  notes?: string | null;
  appImage?: boolean;
  mode?: 'automatic' | 'manual' | 'store';
  store?: 'App Store' | 'TestFlight';
  phase:
    | 'disabled'
    | 'idle'
    | 'checking'
    | 'available'
    | 'downloading'
    | 'downloaded'
    | 'installing'
    | 'error';
  currentVersion: string;
  version: string | null;
  percent: number;
  error: string | null;
  retry: 'check' | 'download' | 'install' | null;
}

export interface BackendSnapshot {
  phase: BackendPhase;
  /** Loopback origin once the backend is ready; null before that. */
  origin: string | null;
  pid: number | null;
  restarts: number;
  startedAt: string | null;
  /** Sanitized failure: a code and a short operator message, never stderr. */
  lastError: { code: string; message: string } | null;
}

export interface VaultSnapshot {
  state: 'available' | 'unavailable';
  backend: 'os-keychain' | 'none';
  platform: string;
  /** Number of key entries stored by the OS keychain, never their material. */
  keyCount: number;
  /** Machine-readable reason when the keychain cannot be used. */
  reason: string | null;
}

/**
 * What the host can and cannot do. Presented to the user verbatim; all
 * `false` entries are deliberate boundaries, not unfinished features.
 */
export interface HostCapabilities {
  localBackend: boolean;
  systemAudioCapture?: boolean;
  osKeychain: boolean;
  /** File access is scoped to tokens issued for native picker selections. */
  arbitraryFileSystem: false;
  /** The host never executes renderer-supplied commands. */
  shellExecution: false;
  /** Closing the window leaves no service behind; the app is window-scoped. */
  backgroundService: false;
  /** One Cordis runtime only: the managed backend, never the Electron main. */
  secondCordisRuntime: false;
}

export interface DesktopHostStatus {
  version: 1;
  app: { version: string; platform: string; arch: string; packaged: boolean };
  backend: BackendSnapshot;
  vault: VaultSnapshot;
  /** `label` is a display string (`~/.keeco` style), never an absolute path. */
  dataRoot: {
    label: string;
    custom: boolean;
    requiresRestart: boolean;
    /** True when the launcher pinned the root (`--data-root`); the UI hides the picker. */
    locked: boolean;
  };
  tray: { enabled: boolean; reason: string | null };
  capabilities: HostCapabilities;
  updatedAt: string;
}

export interface ChosenFile {
  /** Opaque, single-use token the backend resolves through the control channel. */
  token: string;
  name: string;
  size: number;
  mediaType: string | null;
}

export interface DataRootChoice {
  canceled: boolean;
  /** Display label only; the renderer never learns the absolute path. */
  label: string | null;
  requiresRestart: boolean;
}

export interface PickFilesOptions {
  multiple?: boolean;
  /** Extensions without the dot, e.g. `['pdf', 'docx']`; informational only. */
  accept?: string[];
}

/** Display data for the listening companion shown above other applications. */
export interface CompanionSnapshot {
  state: string;
  clock: string;
  topic: string;
  live: boolean;
  quiet: boolean;
  listening: boolean;
  card: { id: string; kind: string; label: string; text: string; mutable: boolean } | null;
  trail: { topic: string; summary: string; time: string; current: boolean }[];
  entries: { id: string; label: string; question: string; text: string }[];
  note: string;
  allowance: string;
  share: number;
  asking: boolean;
  askError: string;
}
export type CompanionIntent =
  | { type: 'quiet'; value: boolean }
  | { type: 'mute'; kind: string }
  | { type: 'ask'; question: string }
  | { type: 'mark' | 'end' | 'open' };

/** The whole renderer-facing host API. Everything else is denied. */
export interface DesktopHostBridge {
  /** `null` withdraws the companion. */
  setCompanion?(snapshot: CompanionSnapshot | null): Promise<void>;
  onCompanionIntent?(listener: (intent: CompanionIntent) => void): () => void;
  readonly nativeBrowser?: import('@keeco/contracts').NativeBrowserDisplay;
  readonly localFiles?: DesktopLocalFiles;
  getWindowActivity?(): Promise<{ visible: boolean; capturing: boolean }>;
  focusWindow?(): Promise<void>;
  onWindowActivity?(
    listener: (state: { visible: boolean; capturing: boolean }) => void
  ): () => void;
  setStartupDark?(dark: boolean): Promise<void>;
  getLanguage?(): Promise<'zh-CN' | 'en-US'>;
  setLanguage?(language: 'zh-CN' | 'en-US'): Promise<void>;
  getUpdate(): Promise<DesktopUpdateSnapshot>;
  checkUpdate(): Promise<DesktopUpdateSnapshot>;
  downloadUpdate(): Promise<DesktopUpdateSnapshot>;
  installUpdate(): Promise<DesktopUpdateSnapshot>;
  onUpdate(listener: (state: DesktopUpdateSnapshot) => void): () => void;
  readonly version: 1;
  getCacheStorage(): Promise<{
    httpBytes: number;
    codeBytes: number | null;
    httpBudget: number;
    codeBudget: number;
  }>;
  clearCaches(): Promise<{
    httpBytes: number;
    codeBytes: number | null;
    httpBudget: number;
    codeBudget: number;
  }>;
  getPerformance(): Promise<{
    cpuPercent: number;
    memoryBytes: number;
    processCount: number;
    sampledAt: string;
  }>;
  acquireCaptureWakeLock?(): Promise<number>;
  releaseCaptureWakeLock?(id: number): Promise<void>;
  getStatus(): Promise<DesktopHostStatus>;
  /** Returns an unsubscribe function. */
  onStatus(listener: (status: DesktopHostStatus) => void): () => void;
  onNavigate(listener: (path: string) => void): () => void;
  chooseDataRoot(): Promise<DataRootChoice>;
  revealDataRoot(): Promise<{ opened: boolean }>;
  pickFiles(options?: PickFilesOptions): Promise<ChosenFile[]>;
}

/* -------------------------------------------------------------------------- */
/* Private host-control line protocol (main process <-> managed backend)       */
/* -------------------------------------------------------------------------- */

/** Hard cap for one request line; enforced before JSON parsing. */
export const CONTROL_MAX_LINE_BYTES = 64 * 1024;

/** Key-ring slot names, not key material. */
export const CONTROL_KEY_ID_PATTERN = /^[a-z0-9][a-z0-9._-]{0,63}$/;

/** Opaque single-use file-selection tokens. */
export const CONTROL_FILE_TOKEN_PATTERN = /^fsel_[a-f0-9]{32}$/;

export const CONTROL_OPS = [
  'hello',
  'host.info',
  'browser.native',
  'network.resolveProxy',
  'vault.status',
  'vault.list',
  'vault.get',
  'vault.put',
  'vault.remove',
  'file.resolve',
  'file.confirmOriginal',
  'file.refreshOriginal',
  'file.readOriginalChunk',
  'file.openManaged',
  'file.deliverManaged',
  'file.commitManaged',
  'project.choose',
  'meeting.open',
  'agenda.reminders',
  'agenda.calendar'
] as const;

export type ControlOp = (typeof CONTROL_OPS)[number];

export interface ControlVaultResult {
  keyId: string;
  /** Standard base64 of exactly 32 bytes. Only ever sent over this channel. */
  masterKey: string;
}

export interface ControlErrorBody {
  code: string;
  message: string;
}

export interface ControlHostInfo {
  nativeComputer?: { binaryPath: string; sha256: string; controllerPid: number };
  systemAudioCapture?: boolean;
  /** Enables user-only PTYs in this host's managed backend, never renderer IPC execution. */
  userTerminals?: boolean;
  appVersion: string;
  platform: string;
  arch: string;
  packaged: boolean;
  protocol: 1;
}
