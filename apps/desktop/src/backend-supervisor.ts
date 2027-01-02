import {
  readLocalHostStartupFailure,
  readLocalHostStartupStage,
  type LocalHostProofPurpose,
  type LocalHostStartupFailure,
  type LocalHostStartupStage
} from '@keeco/contracts/local-browser-access';
/**
 * Supervises the managed backend: a separate Node 24 process running the same
 * API entrypoint, never Electron's embedded runtime and never a second Cordis
 * Context inside the Electron main process.
 *
 * Responsibilities: spawn with an explicit (never inherited) environment,
 * wait for `/health/ready`, restart with bounded backoff after a crash, and
 * drain over parent IPC on Windows or SIGTERM elsewhere, with a bounded
 * SIGKILL fallback when the user really quits. State exposed to
 * the UI is sanitized: phase, pid, restart count and an error code, never
 * stderr contents.
 *
 * Electron-free so it can be exercised under plain Node with a fixture entry.
 */

import { spawn, type ChildProcess } from 'node:child_process';
import { existsSync } from 'node:fs';
import { createRequire } from 'node:module';
import { finished } from 'node:stream/promises';
import { Worker } from 'node:worker_threads';
import { RotatingLog } from './rotating-log.js';
import { request } from 'node:http';
import type { BackendSnapshot, BackendPhase } from './protocol.js';

export interface BackendSupervisorOptions {
  /** Native platform; injectable for host-contract verification. */
  platform?: NodeJS.Platform;
  nodeBinary: string;
  entry: string;
  args: string[];
  cwd: string;
  /** Complete child environment; the supervisor never inherits the parent's. */
  env: Record<string, string>;
  port: number;
  logFile: string;
  startupTimeoutMs: number;
  extendStartupOnProgress?: boolean;
  drainTimeoutMs: number;
  maxRestarts: number;
  onStatus?: (snapshot: BackendSnapshot) => void;
  onStartupStage?: (stage: LocalHostStartupStage) => void;
  onStartupOutput?: (chunk: Buffer) => void;
  log?: (event: string, detail?: string) => void;
}

export interface BackendExitReport {
  clean: boolean;
  code: number | null;
  signal: NodeJS.Signals | null;
}

const PROBE_INTERVAL_MS = 250;
const PROBE_TIMEOUT_MS = 1000;
const BROWSER_PROBE_TIMEOUT_MS = 3000;
const KILL_GRACE_MS = 3000;
/** A backend that stayed ready this long is considered healthy again. */
const STABLE_UPTIME_MS = 60_000;

export class BackendSupervisor {
  private readonly options: BackendSupervisorOptions;
  private child: ChildProcess | null = null;
  private nextRequest = 0;
  private audioEnabled = false;
  private audioGeneration = 0;
  private exitPromise: Promise<BackendExitReport> | null = null;
  private draining: Promise<BackendExitReport> | null = null;
  private launching: Promise<void> | null = null;
  private logStream: RotatingLog | null = null;
  private logClosed: Promise<void> = Promise.resolve();
  private restartTimer: NodeJS.Timeout | null = null;
  private stabilityTimer: NodeJS.Timeout | null = null;
  private desiredRunning = false;
  private phase: BackendPhase = 'stopped';
  private restarts = 0;
  private failureStreak = 0;
  private startedAt: string | null = null;
  private startupProgress: { stage: LocalHostStartupStage; at: number } | null = null;
  private lastError: { code: string; message: string } | null = null;
  private origin: string | null = null;
  private readonly launchEpoch: { value: number } = { value: 0 };

  constructor(options: BackendSupervisorOptions) {
    this.options = options;
  }

  snapshot(): BackendSnapshot {
    return {
      phase: this.phase,
      origin: this.phase === 'ready' ? this.origin : null,
      pid: this.child?.pid ?? null,
      restarts: this.restarts,
      startedAt: this.startedAt,
      lastError: this.lastError
    };
  }

  /** Only main holds this child-process endpoint. A response belongs to one launch. */
  requestLocalBootstrapProof(purpose: LocalHostProofPurpose = 'desktop-session'): Promise<string> {
    const child = this.child;
    if (this.phase !== 'ready' || !child?.connected)
      return Promise.reject(new Error('local_bootstrap_unavailable'));
    return requestChildBootstrapProof(child, ++this.nextRequest, purpose).then((proof) => {
      if (this.child !== child || this.phase !== 'ready')
        throw new Error('local_bootstrap_unavailable');
      return proof;
    });
  }

  get systemAudioAvailable(): boolean {
    return this.phase === 'ready' && !!this.child?.connected && this.audioEnabled;
  }

  async authorizeSystemAudio(): Promise<boolean> {
    const child = this.child;
    if (!child || !this.systemAudioAvailable) return false;
    const generation = this.audioGeneration;
    const reply = await requestChildReply(child, {
      type: 'local-system-audio',
      id: ++this.nextRequest
    });
    return (
      this.child === child &&
      this.systemAudioAvailable &&
      this.audioGeneration === generation &&
      !!reply &&
      'allowed' in reply &&
      reply.allowed === true
    );
  }

  /** Spawns the backend and resolves once `/health/ready` answers ready. */
  async start(): Promise<void> {
    if (this.desiredRunning || this.draining || this.child)
      throw new Error('backend_already_started');
    this.desiredRunning = true;
    this.lastError = null;
    this.launching = this.launch('starting');
    await this.launching;
    await this.waitUntilReady(this.options.startupTimeoutMs);
  }

  /** Bounded shutdown: parent IPC disconnect on Windows, SIGTERM elsewhere. */
  drain(): Promise<BackendExitReport> {
    return (this.draining ??= this.stop().finally(() => {
      this.draining = null;
    }));
  }

  private async stop(): Promise<BackendExitReport> {
    this.desiredRunning = false;
    this.clearRestart();
    this.clearStability();
    const child = this.child;
    if (child === null || this.exitPromise === null) {
      // A launch may still be acquiring the log, before spawn publishes a child.
      const launched = this.launching
        ? await within(
            this.launching.catch(() => undefined),
            KILL_GRACE_MS
          )
        : undefined;
      this.finishLog();
      const closed = await within(this.logClosed, KILL_GRACE_MS);
      this.setPhase('stopped');
      return { clean: launched !== null && closed !== null, code: null, signal: null };
    }
    this.setPhase('stopping');
    const exitPromise = this.exitPromise;
    if ((this.options.platform ?? process.platform) === 'win32') {
      // Windows SIGTERM is an abrupt termination, not a catchable shutdown.
      // Only the spawning parent owns this channel; no renderer/HTTP command.
      if (child.connected) child.disconnect();
    } else child.kill('SIGTERM');
    const exited = await within(exitPromise, this.options.drainTimeoutMs);
    if (exited !== null) {
      this.finishLog();
      await within(this.logClosed, KILL_GRACE_MS);
      this.setPhase('stopped');
      return exited;
    }
    this.options.log?.('backend_drain_timeout');
    child.kill('SIGKILL');
    const killed = await within(exitPromise, KILL_GRACE_MS);
    this.finishLog();
    await within(this.logClosed, KILL_GRACE_MS);
    this.setPhase('stopped');
    return killed ?? { clean: false, code: null, signal: 'SIGKILL' };
  }

  /** Emergency stop. Leaves no restart scheduled. */
  kill(): void {
    this.desiredRunning = false;
    this.clearRestart();
    this.clearStability();
    const child = this.child;
    if (child !== null) {
      child.kill('SIGKILL');
    }
    this.finishLog();
    this.setPhase('stopped');
  }

  private async launch(phase: BackendPhase): Promise<void> {
    const epoch = ++this.launchEpoch.value;
    this.startupProgress = null;
    this.setPhase(phase);
    this.origin = `http://127.0.0.1:${this.options.port}`;
    await this.logClosed;
    if (!this.desiredRunning || epoch !== this.launchEpoch.value) throw new Error('backend_exited');
    const logStream = await RotatingLog.open(this.options.logFile);
    logStream.on('error', () => {
      this.options.log?.('backend_log_write_failed');
      this.child?.stdout?.resume();
      this.child?.stderr?.resume();
    });
    if (!this.desiredRunning || epoch !== this.launchEpoch.value) {
      logStream.end();
      await finished(logStream).catch(() => undefined);
      throw new Error('backend_exited');
    }
    this.logStream = logStream;

    const child = spawn(this.options.nodeBinary, [this.options.entry, ...this.options.args], {
      cwd: this.options.cwd,
      env: this.options.env,
      stdio: ['ignore', 'pipe', 'pipe', 'ipc'],
      windowsHide: true
    });
    this.child = child;
    this.audioEnabled = false;
    const setAudio = (enabled: boolean) => {
      if (this.child !== child || this.audioEnabled === enabled) return;
      this.audioEnabled = enabled;
      if (!enabled) this.audioGeneration++;
      if (this.phase === 'ready') this.options.onStatus?.(this.snapshot());
    };
    child.on('message', (value: unknown) => {
      if (
        !value ||
        typeof value !== 'object' ||
        !('type' in value) ||
        value.type !== 'local-system-audio-state'
      )
        return;
      setAudio('enabled' in value && value.enabled === true);
    });
    child.once('disconnect', () => setAudio(false));
    this.startedAt = new Date().toISOString();
    let startupFailure: LocalHostStartupFailure | null = null;
    if (phase === 'starting') {
      if (this.options.onStartupOutput) {
        child.stdout?.on('data', this.options.onStartupOutput);
        child.stderr?.on('data', this.options.onStartupOutput);
      }
      child.on('message', (message: unknown) => {
        if (this.child !== child || this.phase !== 'starting') return;
        startupFailure ??= readLocalHostStartupFailure(message);
        const stage = readLocalHostStartupStage(message);
        const previous = this.startupProgress?.stage;
        if (!stage || stage === previous || previous === 'builtin-apps') return;
        this.startupProgress = { stage, at: Date.now() };
        this.options.onStartupStage?.(stage);
      });
    }
    child.stdout?.pipe(logStream, { end: false });
    child.stderr?.pipe(logStream, { end: false });
    const parentIpc = (this.options.platform ?? process.platform) === 'win32';
    const outputEnded = parentIpc
      ? Promise.all(
          [child.stdout, child.stderr].map((stream) =>
            stream ? finished(stream).catch(() => undefined) : Promise.resolve()
          )
        ).then(() => undefined)
      : Promise.resolve();

    const exitReport = new Promise<BackendExitReport>((resolve) => {
      child.once('error', (error) => {
        if (epoch !== this.launchEpoch.value) return;
        this.markSpawnFailure((error as NodeJS.ErrnoException).code ?? 'unknown');
        resolve({ clean: false, code: null, signal: null });
      });
      // The exit event is the process receipt. Node's IPC disconnect path
      // can omit close even after exit; drain output streams separately.
      child.once(parentIpc ? 'exit' : 'close', (code, signal) => {
        void (async () => {
          if (parentIpc) await within(outputEnded, KILL_GRACE_MS);
          if (epoch !== this.launchEpoch.value) return;
          this.options.log?.('backend_exit', String(code ?? signal ?? 'unknown'));
          const report: BackendExitReport = { clean: code === 0, code, signal };
          this.child = null;
          this.exitPromise = null;
          this.finishLog();
          resolve(report);
          this.handleUnexpectedExit(report, startupFailure);
        })();
      });
    });
    this.exitPromise = exitReport;

    // Resolve only once the OS actually created the process; a missing binary
    // or entrypoint must fail now, not after the readiness timeout.
    await new Promise<void>((resolve, reject) => {
      child.once('spawn', () => resolve());
      child.once('error', () => reject(new Error('backend_spawn_failed')));
    });
  }

  private markSpawnFailure(detail: string): void {
    this.desiredRunning = false;
    this.child = null;
    this.exitPromise = null;
    this.finishLog();
    this.options.log?.('backend_spawn_failed', detail);
    this.lastError = {
      code: 'backend_spawn_failed',
      message: '无法启动本地后端进程。'
    };
    this.setPhase('failed');
  }

  private handleUnexpectedExit(
    report: BackendExitReport,
    startupFailure: LocalHostStartupFailure | null
  ): void {
    this.clearStability();
    if (!this.desiredRunning) {
      this.setPhase('stopped');
      return;
    }
    if (this.phase === 'starting') {
      // The failure window owns the next attempt. Only a previously ready backend auto-restarts.
      this.desiredRunning = false;
      this.lastError = {
        code: startupFailure ?? 'backend_exited',
        message: '本地服务在启动期间停止。'
      };
      this.setPhase('failed');
      return;
    }
    this.restarts += 1;
    this.failureStreak += 1;
    if (this.failureStreak > this.options.maxRestarts) {
      this.desiredRunning = false;
      this.lastError = {
        code: 'backend_crash_loop',
        message: '本地后端持续退出；已不再重启。'
      };
      this.setPhase('failed');
      return;
    }
    this.lastError = {
      code: 'backend_exited',
      message: '本地后端意外退出，正在重启。'
    };
    this.setPhase('restarting');
    const delayMs = Math.min(250 * 2 ** (this.failureStreak - 1), 30_000);
    this.restartTimer = setTimeout(() => {
      this.restartTimer = null;
      if (!this.desiredRunning) return;
      this.launching = this.launch('restarting');
      const epoch = this.launchEpoch.value;
      void this.launching
        .then(() => this.waitUntilReady(this.options.startupTimeoutMs))
        .catch(() => {
          if (!this.desiredRunning || epoch !== this.launchEpoch.value) return;
          this.options.log?.(
            'backend_restart_failed',
            report.code === null ? 'no_exit_code' : String(report.code)
          );
          const child = this.child;
          if (child !== null) child.kill('SIGKILL');
        });
    }, delayMs);
    this.restartTimer.unref?.();
  }

  private async waitUntilReady(timeoutMs: number): Promise<void> {
    const child = this.child;
    if (!child) throw new Error(this.lastError?.code ?? 'backend_exited');
    let notify!: () => void;
    const hint = new Promise<void>((resolve) => {
      notify = resolve;
    });
    const onMessage = (message: unknown) => {
      if (
        message &&
        typeof message === 'object' &&
        'type' in message &&
        message.type === 'local-ready'
      )
        notify();
    };
    child.on('message', onMessage);
    try {
      await this.pollUntilReady(timeoutMs, hint);
    } finally {
      child.off('message', onMessage);
    }
  }

  private async pollUntilReady(timeoutMs: number, hint: Promise<void> | null): Promise<void> {
    const startedAt = Date.now();
    const deadline = () => {
      const progressAt = this.options.extendStartupOnProgress
        ? this.startupProgress?.at
        : undefined;
      return Math.max(startedAt, progressAt ?? startedAt) + timeoutMs;
    };
    let lastCode: string;
    for (;;) {
      // A busy startup can delay the host's timers until after the deadline.
      // Confirm readiness once more before declaring failure: the backend may
      // have started listening during the final probe or polling interval.
      const finalProbe = Date.now() >= deadline();
      const child = this.child;
      if (child === null || !this.desiredRunning) {
        throw new Error(this.lastError?.code ?? 'backend_exited');
      }
      const probe = await probeReadiness(this.options.port, PROBE_TIMEOUT_MS);
      if (this.child !== child || !this.desiredRunning)
        throw new Error(this.lastError?.code ?? 'backend_exited');
      if (probe.ready) {
        this.lastError = null;
        this.setPhase('ready');
        this.scheduleStability();
        this.options.log?.('backend_ready');
        return;
      }
      lastCode = probe.code;
      const remaining = deadline() - Date.now();
      if (finalProbe && remaining <= 0) break;
      const wait = Math.min(PROBE_INTERVAL_MS, Math.max(0, remaining));
      // IPC only wakes the next HTTP probe. Older or custom backends may never signal.
      if (hint) {
        if ((await within(hint, wait)) !== null) hint = null;
      } else await delay(wait);
    }
    this.lastError = {
      code: 'backend_start_timeout',
      message: '本地后端未及时就绪。'
    };
    this.setPhase('failed');
    const detail = `stage=${this.startupProgress?.stage ?? 'environment'} probe=${lastCode}`;
    this.logStream?.write(`[desktop-host] backend_start_timeout ${detail}\n`);
    this.options.log?.('backend_start_timeout', detail);
    throw new Error('backend_start_timeout');
  }

  private setPhase(phase: BackendPhase): void {
    this.phase = phase;
    this.options.onStatus?.(this.snapshot());
  }

  private clearRestart(): void {
    if (this.restartTimer !== null) {
      clearTimeout(this.restartTimer);
      this.restartTimer = null;
    }
  }

  private scheduleStability(): void {
    this.clearStability();
    this.stabilityTimer = setTimeout(() => {
      this.stabilityTimer = null;
      this.failureStreak = 0;
    }, STABLE_UPTIME_MS);
    this.stabilityTimer.unref?.();
  }

  private clearStability(): void {
    if (this.stabilityTimer !== null) {
      clearTimeout(this.stabilityTimer);
      this.stabilityTimer = null;
    }
  }

  private finishLog(): void {
    const stream = this.logStream;
    this.logStream = null;
    if (stream !== null) {
      this.logClosed = finished(stream).catch(() => undefined);
      stream.end();
    }
  }
}

/** One private process-IPC request. The caller owns this exact child process. */
export async function requestChildBootstrapProof(
  child: ChildProcess,
  id: number,
  purpose: LocalHostProofPurpose = 'desktop-session'
): Promise<string> {
  const reply = await requestChildReply(child, { type: 'local-bootstrap', id, purpose });
  if (
    reply &&
    'proof' in reply &&
    typeof reply.proof === 'string' &&
    /^[A-Za-z0-9_-]{43}$/.test(reply.proof)
  )
    return reply.proof;
  throw new Error('local_bootstrap_unavailable');
}

function requestChildReply(
  child: ChildProcess,
  request:
    | { type: 'local-bootstrap'; id: number; purpose: LocalHostProofPurpose }
    | { type: 'local-system-audio'; id: number }
): Promise<object | undefined> {
  return new Promise((resolve) => {
    const finish = (reply?: object) => {
      clearTimeout(timer);
      child.off('message', onMessage);
      child.off('disconnect', onDisconnect);
      resolve(reply);
    };
    const onDisconnect = () => finish();
    const onMessage = (value: unknown) => {
      if (
        !value ||
        typeof value !== 'object' ||
        !('type' in value) ||
        value.type !== request.type ||
        !('id' in value) ||
        value.id !== request.id
      )
        return;
      finish(value);
    };
    const timer = setTimeout(onDisconnect, 3000);
    child.on('message', onMessage);
    child.once('disconnect', onDisconnect);
    try {
      child.send(request, (error) => {
        if (error) finish();
      });
    } catch {
      finish();
    }
  });
}

export interface BackendEnvironmentOptions {
  platform: string;
  /** Contained HOME: the backend never writes into the real home directory. */
  homeDir: string;
  tmpDir: string;
  /** Windows only; needed for DLL resolution in a scrubbed environment. */
  systemRoot?: string;
  extra?: Record<string, string>;
}

/** Resolve only browser binaries in the desktop host's environment, before
 * isolating HOME. Use the backend's pinned Playwright registry so custom
 * cache locations and platform-specific revisions follow its installer. */
export function installedBrowserEnvironment(backendEntry: string): Record<string, string> {
  try {
    const driver = createRequire(backendEntry).resolve(
      '@keeco/browser-use-playwright/package.json'
    );
    const playwright = createRequire(driver).resolve('playwright');
    const { registry } = createRequire(playwright)('playwright-core/lib/coreBundle') as {
      registry: {
        registryDirectory: string;
        registry: { findExecutable(name: string): { executablePath(): string } };
      };
    };
    if (existsSync(registry.registry.findExecutable('chromium').executablePath()))
      return { PLAYWRIGHT_BROWSERS_PATH: registry.registryDirectory };
  } catch {
    // Browser Use is optional. The isolated backend can still use an install
    // in its own HOME or report that the runtime needs to be installed.
  }
  return {};
}

/** Keep the Playwright registry's module graph out of the long-lived main process. */
export async function probeBrowserEnvironment(
  backendEntry: string,
  startupTimeoutMs = BROWSER_PROBE_TIMEOUT_MS
): Promise<Record<string, string>> {
  let worker: Worker;
  try {
    worker = new Worker(new URL('./browser-registry-worker.js', import.meta.url), {
      workerData: backendEntry,
      execArgv: []
    });
    const probe = new Promise<Record<string, string>>((resolve, reject) => {
      worker.once('message', (path: unknown) => {
        resolve(typeof path === 'string' ? { PLAYWRIGHT_BROWSERS_PATH: path } : {});
      });
      worker.once('error', reject);
      worker.once('exit', () => reject(Error('browser_registry_worker_stopped')));
    });
    const result = await within(probe, Math.min(startupTimeoutMs, BROWSER_PROBE_TIMEOUT_MS));
    if (result !== null) return result;
  } catch {
    return installedBrowserEnvironment(backendEntry);
  }
  // A slow filesystem can also stall termination. Never probe it again on the main thread.
  void worker.terminate().catch(() => {});
  worker.unref();
  return {};
}

/**
 * Builds the complete child environment. Nothing is inherited: the ambient
 * environment must not be read in `apps/**` (boundary rule), and inherited
 * variables are an authority leak into the managed process.
 */
export function buildBackendEnvironment(
  options: BackendEnvironmentOptions
): Record<string, string> {
  const environment: Record<string, string> = {
    NODE_ENV: 'production',
    LANG: 'en_US.UTF-8',
    LC_ALL: 'en_US.UTF-8',
    HOME: options.homeDir,
    TMPDIR: options.tmpDir,
    TMP: options.tmpDir,
    TEMP: options.tmpDir
  };
  if (options.platform === 'win32') {
    const root = options.systemRoot ?? '';
    environment['SystemRoot'] = root;
    environment['WINDIR'] = root;
    environment['USERPROFILE'] = options.homeDir;
    environment['PATH'] = [root ? `${root}\\System32` : '', root].filter(Boolean).join(';');
  } else if (options.platform === 'darwin') {
    environment['PATH'] = '/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin:/usr/sbin:/sbin';
  } else {
    environment['PATH'] = '/usr/local/bin:/usr/bin:/bin:/usr/sbin:/sbin';
  }
  for (const [key, value] of Object.entries(options.extra ?? {})) {
    // Never allow the caller to smuggle NODE_OPTIONS or a key path into argv/env.
    if (key === 'NODE_OPTIONS' || key === 'NODE_PATH' || key === 'ELECTRON_RUN_AS_NODE') continue;
    environment[key] = value;
  }
  return environment;
}

export interface ReadinessProbeResult {
  ready: boolean;
  code: string;
}

/** Probes the backend's own readiness endpoint on loopback. */
export function probeReadiness(port: number, timeoutMs: number): Promise<ReadinessProbeResult> {
  return new Promise((resolve) => {
    const req = request(
      {
        host: '127.0.0.1',
        port,
        path: '/health/ready',
        method: 'GET',
        timeout: timeoutMs,
        headers: { accept: 'application/json' }
      },
      (response) => {
        let body = '';
        response.setEncoding('utf8');
        response.on('data', (chunk: string) => {
          if (body.length < 8192) body += chunk;
        });
        response.on('end', () => {
          if (response.statusCode !== 200) {
            resolve({ ready: false, code: `backend_status_${response.statusCode ?? 'unknown'}` });
            return;
          }
          try {
            const parsed: unknown = JSON.parse(body);
            const ready =
              parsed !== null &&
              typeof parsed === 'object' &&
              (parsed as { ready?: unknown }).ready === true;
            resolve(
              ready ? { ready: true, code: 'ready' } : { ready: false, code: 'backend_not_ready' }
            );
          } catch {
            resolve({ ready: false, code: 'backend_probe_invalid' });
          }
        });
      }
    );
    req.on('timeout', () => {
      req.destroy();
      resolve({ ready: false, code: 'backend_probe_timeout' });
    });
    req.on('error', (error: NodeJS.ErrnoException) => {
      resolve({ ready: false, code: error.code ?? 'backend_probe_failed' });
    });
    req.end();
  });
}

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => {
    const timer = setTimeout(resolve, ms);
    timer.unref?.();
  });
}

/** Resolves null when the deadline wins. */
async function within<T>(promise: Promise<T>, timeoutMs: number): Promise<T | null> {
  let timer: NodeJS.Timeout | null = null;
  try {
    return await Promise.race([
      promise,
      new Promise<null>((resolve) => {
        timer = setTimeout(() => resolve(null), timeoutMs);
      })
    ]);
  } finally {
    if (timer !== null) clearTimeout(timer);
  }
}
