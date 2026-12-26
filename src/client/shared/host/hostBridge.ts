import type { DesktopLocalFiles } from '@keeco/contracts';
import { interfaceCopy } from '../interfaceCopy';
/**
 * Structural view of the desktop host bridge (`window.keecoHost`).
 *
 * The renderer must keep working when KeeCo is served from a browser or the
 * cloud, where no host exists: every helper here degrades to `null` instead of
 * throwing. The contract is mirrored structurally — the browser closure may
 * not import `apps/desktop` — and only display facts are read: the data-root
 * *label*, never a host path, and vault key *counts*, never key material.
 */

export type HostBackendPhase =
  'starting' | 'ready' | 'restarting' | 'stopping' | 'stopped' | 'failed';

export interface HostStatusSnapshot {
  version: 1;
  app: { version: string; platform: string; arch: string; packaged: boolean };
  backend: {
    phase: HostBackendPhase;
    restarts: number;
    lastError: { code: string; message: string } | null;
  };
  vault: {
    state: 'available' | 'unavailable';
    backend: string;
    keyCount: number;
    reason: string | null;
  };
  dataRoot: { label: string; custom: boolean; requiresRestart: boolean; locked: boolean };
  tray: { enabled: boolean; reason: string | null };
  capabilities: {
    localBackend: boolean;
    systemAudioCapture?: boolean;
    osKeychain: boolean;
    arbitraryFileSystem: false;
    shellExecution: false;
    backgroundService: false;
    secondCordisRuntime: false;
  };
  updatedAt: string;
}

export interface HostBridge {
  readonly nativeBrowser?: import('@keeco/contracts').NativeBrowserDisplay;
  readonly localFiles?: DesktopLocalFiles;
  setStartupDark?(dark: boolean): Promise<void>;
  acquireCaptureWakeLock?(): Promise<number>;
  releaseCaptureWakeLock?(id: number): Promise<void>;
  getCacheStorage?(): Promise<{
    httpBytes: number;
    codeBytes: number | null;
    httpBudget: number;
    codeBudget: number;
  }>;
  clearCaches?(): Promise<{
    httpBytes: number;
    codeBytes: number | null;
    httpBudget: number;
    codeBudget: number;
  }>;
  getUpdate?(): Promise<DesktopUpdateState>;
  checkUpdate?(): Promise<DesktopUpdateState>;
  downloadUpdate?(): Promise<DesktopUpdateState>;
  installUpdate?(): Promise<DesktopUpdateState>;
  onUpdate?(listener: (state: DesktopUpdateState) => void): () => void;
  readonly version: 1;
  getWindowActivity?(): Promise<{ visible: boolean; capturing: boolean }>;
  focusWindow?(): Promise<void>;
  /** The listening companion drawn above other applications; `null` withdraws it. */
  setCompanion?(snapshot: HostCompanionSnapshot | null): Promise<void>;
  onCompanionIntent?(listener: (intent: HostCompanionIntent) => void): () => void;
  onWindowActivity?(
    listener: (state: { visible: boolean; capturing: boolean }) => void
  ): () => void;
  revealDataRoot?(): Promise<{ opened: boolean }>;
  getPerformance?(): Promise<{
    cpuPercent: number;
    memoryBytes: number;
    processCount: number;
    sampledAt: string;
  }>;
  getStatus(): Promise<HostStatusSnapshot>;
  onStatus(listener: (status: HostStatusSnapshot) => void): () => void;
  /** Optional for compatibility with older installed desktop hosts. */
  onNavigate?(listener: (path: string) => void): () => void;
}

export interface DesktopUpdateState {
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

type HostCarrier = { keecoHost?: unknown };

/** Reads the bridge only if it has the exact two functions we call. */
export interface HostCompanionSnapshot {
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
export type HostCompanionIntent =
  | { type: 'quiet'; value: boolean }
  | { type: 'mute'; kind: string }
  | { type: 'ask'; question: string }
  | { type: 'mark' | 'end' | 'open' };

export function readHostBridge(target: unknown = globalThis): HostBridge | null {
  if (target === null || typeof target !== 'object') return null;
  const candidate = (target as HostCarrier).keecoHost;
  if (candidate === null || typeof candidate !== 'object') return null;
  const record = candidate as Record<string, unknown>;
  if (record['version'] !== 1) return null;
  if (typeof record['getStatus'] !== 'function' || typeof record['onStatus'] !== 'function')
    return null;
  return candidate as HostBridge;
}

export type HostTone = 'ready' | 'pending' | 'warning' | 'offline';

// Mirrors the desktop startup guidance titles; an unknown code never becomes UI copy.
const startupFailureTitles: Readonly<Record<string, string>> = {
  desktop_data_root_unwritable: '无法写入数据文件夹',
  desktop_data_root_not_absolute: '找不到指定的数据文件夹',
  desktop_template_missing: '安装文件不完整',
  desktop_backend_missing: '安装文件不完整',
  desktop_node_binary_required: '安装文件不完整',
  desktop_renderer_missing: '缺少工作区界面文件',
  desktop_node_runtime_missing: '缺少本地运行组件',
  backend_spawn_failed: '本地服务无法启动',
  backend_stop_pending: '上一次启动仍在结束',
  backend_start_timeout: '打开工作区超时',
  backend_exited: '工作区未能打开',
  backend_crash_loop: '本地服务多次中断',
  desktop_config_invalid: '无法读取启动配置',
  desktop_config_missing: '无法读取启动配置',
  desktop_config_mismatch: '启动配置中的地址不一致',
  desktop_port_unavailable: '无法建立本机连接',
  desktop_arg_invalid: '启动选项无效',
  renderer_load_failed: '无法显示工作区',
  host_key_unavailable: '无法使用系统钥匙库',
  local_key_locked: '无法使用系统钥匙库',
  local_key_unavailable: '工作区密钥暂不可用',
  local_disk_full: '可用磁盘空间不足',
  local_data_in_use: '工作区正被占用',
  local_data_readonly: '工作区资料只读',
  local_data_newer: '这份资料需要更新版本的 KeeCo',
  local_data_check_failed: '工作区资料未通过检查',
  local_data_upgrade_failed: '工作区资料升级中断',
  local_port_in_use: '本地连接已被占用',
  desktop_start_failed: '工作区未能打开'
};

function startupFailureTitle(code: string | undefined): string {
  const title = code ? startupFailureTitles[code] : undefined;
  return interfaceCopy(title ?? '启动未完成，原因未知');
}

/**
 * One display line for the desktop header chip. `null` means "no host here";
 * the caller then renders nothing at all rather than implying a local backend.
 */
export function hostSummary(
  status: HostStatusSnapshot
): { label: string; tone: HostTone; title: string } | null {
  const phase = status.backend.phase;
  const vaultUnavailable = status.vault.state === 'unavailable';
  const base = {
    title: `本机数据：${status.dataRoot.label}（${status.tray.enabled ? '托盘常驻' : '关闭后退出'}）`
  };
  if (vaultUnavailable) {
    return {
      ...base,
      label: '本机密钥不可用',
      tone: 'warning',
      title: `${base.title}；系统钥匙串不可用，凭据功能已锁定`
    };
  }
  if (phase === 'ready') {
    return {
      ...base,
      label:
        status.backend.restarts > 0
          ? `本机服务已恢复（${status.backend.restarts} 次重启）`
          : '本机服务已就绪',
      tone: 'ready'
    };
  }
  if (phase === 'failed') {
    return {
      ...base,
      label: '本机服务启动失败',
      tone: 'warning',
      title: `${base.title}；${startupFailureTitle(status.backend.lastError?.code)}`
    };
  }
  if (phase === 'stopped' || phase === 'stopping') {
    return { ...base, label: '本机服务已停止', tone: 'offline' };
  }
  return {
    ...base,
    label: phase === 'restarting' ? '本机服务重启中' : '本机服务启动中',
    tone: 'pending'
  };
}
