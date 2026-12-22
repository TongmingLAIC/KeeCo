import { migrateLocalOwnerTables } from '@keeco/identity/portable';
import { randomBytes } from 'node:crypto';
import { access, realpath, stat } from 'node:fs/promises';
import { constants } from 'node:fs';
import { basename, delimiter, join, isAbsolute } from 'node:path';
import { execFile } from 'node:child_process';
import { isDeepStrictEqual, promisify } from 'node:util';
import { userInfo } from 'node:os';
import { newEntityId } from '@keeco/ids';
import type {
  PluginComponentBinding,
  TerminalTarget,
  TerminalOperation,
  UserTerminalInfo,
  UserTerminalFrame,
  UserTerminalEnvironment
} from '@keeco/contracts';
import type { SqliteDatabase } from '@keeco/storage/local';
import type { IPty } from 'node-pty';
import headless from '@xterm/headless';
import { SerializeAddon } from '@xterm/addon-serialize';

export interface TerminalActor {
  ownerId: string;
  tenantId: string;
  userId: string;
}
export interface TerminalAuthority extends TerminalTarget {
  directory: string;
  validate(): Promise<void>;
}
type TerminalAction =
  'environment' | 'list' | 'create' | Exclude<TerminalOperation['action'], 'detach' | 'close'>;
export interface TerminalPluginUse {
  owner: TerminalActor & { deviceId: string };
  binding: PluginComponentBinding;
  signal: AbortSignal;
  assert(): Promise<void>;
}
export interface UserTerminalOptions {
  db: SqliteDatabase;
  plugin: {
    acquire(operation: `terminal.${TerminalAction}`): Promise<TerminalPluginUse>;
    onStop(callback: () => Promise<void>): () => void;
  };
  authorize(actor: TerminalActor, target: TerminalTarget): Promise<TerminalAuthority>;
  available(): Promise<boolean>;
  /** Trusted test/host override; never accepted from HTTP. */
  homeDirectory?: string;
}
export class UserTerminalError extends Error {
  constructor(
    readonly code: string,
    message: string,
    readonly status = 409
  ) {
    super(message);
  }
}
const refused = () =>
  new UserTerminalError('terminal_control_lost', '当前窗口没有输入控制权，请重新接管。');
const unavailable = () =>
  new UserTerminalError(
    'terminal_plugin_unavailable',
    '本机终端插件不可用，请检查插件启用状态。',
    503
  );
const sameActor = (a: TerminalActor, b: TerminalActor) =>
  a.ownerId === b.ownerId && a.tenantId === b.tenantId && a.userId === b.userId;
const sameInstallation = (a: TerminalPluginUse, b: TerminalPluginUse) =>
  !a.signal.aborted &&
  !b.signal.aborted &&
  sameActor(a.owner, b.owner) &&
  a.owner.deviceId === b.owner.deviceId &&
  isDeepStrictEqual(a.binding, b.binding);
const delay = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));
interface Live {
  actor: TerminalActor;
  grant: TerminalPluginUse;
  info: UserTerminalInfo;
  authority: TerminalAuthority;
  pty: IPty;
  screen: InstanceType<typeof headless.Terminal>;
  serializer: SerializeAddon;
  sequence: number;
  frames: { sequence: number; data: string }[];
  bytes: number;
  flush: Promise<void>;
  pendingBytes: number;
  lease: string | null;
  leaseUntil: number;
  stopping?: Promise<void>;
  processes: Map<number, string>;
  finalScreen?: string;
  operationQueue: Promise<unknown>;
  processTrackingInitialized: boolean;
  startupSnapshot?: Promise<void>;
}
/** User-only local shells. No model tool registration and no agent grant widening. */
export class UserTerminalService {
  private live = new Map<string, Live>();
  private requests = new Map<string, { fingerprint: string; pending: Promise<UserTerminalInfo> }>();
  private active = true;
  private timer: ReturnType<typeof setInterval> | undefined;
  private unsubscribe?: () => void;
  private checking = false;
  private inFlightSweepSnapshot: Promise<void> | null = null;
  constructor(private readonly options: UserTerminalOptions) {}
  async initialize() {
    await this.options.db.query(`CREATE TABLE IF NOT EXISTS user_terminal_events (
      id TEXT PRIMARY KEY, terminal_id TEXT NOT NULL, account_id TEXT NOT NULL,
      event TEXT NOT NULL, created_at TEXT NOT NULL, context_json TEXT NOT NULL DEFAULT '{}')`);
    const columns = await this.options.db.query('PRAGMA table_info(user_terminal_events)');
    if (!columns.rows.some((column) => column.name === 'context_json'))
      await this.options.db.query(
        "ALTER TABLE user_terminal_events ADD COLUMN context_json TEXT NOT NULL DEFAULT '{}'"
      );
    await migrateLocalOwnerTables(this.options.db, 'terminal_events', [
      { table: 'user_terminal_events', legacyColumn: 'account_id', ownerColumn: 'owner_id' }
    ]);
    this.unsubscribe = this.options.plugin.onStop(() => this.releaseAll());
    this.timer = setInterval(() => {
      void this.checkAuthority();
    }, 2000);
    this.timer.unref();
  }
  private async audit(live: Live, event: string) {
    await this.options.db.query(
      'INSERT INTO user_terminal_events (id, terminal_id, owner_id, event, created_at, context_json) VALUES (?, ?, ?, ?, ?, ?)',
      [
        newEntityId(),
        live.info.id,
        live.actor.ownerId,
        event,
        new Date().toISOString(),
        JSON.stringify({
          sessionId: live.info.sessionId,
          projectId: live.info.projectId,
          shell: live.info.shell,
          directory: live.info.directory,
          pluginVersion: '0.1.0',
          packageKey: live.grant.binding.packageKey,
          packageDigest: live.grant.binding.packageDigest,
          installationId: live.grant.binding.installationId,
          controlVersion: live.grant.binding.controlVersion
        })
      ]
    );
  }
  private async checkAuthority() {
    if (this.checking || !this.active) return;
    this.checking = true;
    try {
      const candidates = [...this.live.values()]
        .filter(
          (live) =>
            live.processTrackingInitialized &&
            (live.info.state === 'running' ||
              (live.info.state === 'exited' && live.processes.size > 0))
        )
        .map((live) => ({ live, knownParents: new Map(live.processes) }));
      if (!candidates.length) return;
      // Record descendants before validators can yield or a shell exits/closes and reparents them.
      const snapshotPass = (async () => {
        const snapshot =
          process.platform === 'win32' ? null : await processSnapshot().catch(() => null);
        if (snapshot !== null) {
          for (const { live, knownParents } of candidates) {
            if (live.info.state === 'running' || live.info.state === 'exited') {
              applyProcessSnapshot(live, snapshot, false);
            } else if (live.info.state === 'closing') {
              addDescendantsFromSnapshot(live, snapshot, knownParents);
            }
          }
        }
      })();
      this.inFlightSweepSnapshot = snapshotPass;
      try {
        await snapshotPass;
      } finally {
        if (this.inFlightSweepSnapshot === snapshotPass) this.inFlightSweepSnapshot = null;
      }
      await Promise.all(
        candidates.map(async ({ live }) => {
          if (
            live.info.state !== 'running' &&
            !(live.info.state === 'exited' && live.processes.size > 0)
          )
            return;
          try {
            await this.assertAvailable();
            await live.authority.validate();
            await this.assertGrant(live.grant);
          } catch {
            await this.stop(live).catch(() => undefined);
          }
        })
      );
    } finally {
      this.checking = false;
    }
  }
  private async assertAvailable() {
    if (!this.active || !(await this.options.available()))
      throw new UserTerminalError('terminal_unavailable', '当前宿主未提供本机终端。', 503);
  }
  private async acquire(actor: TerminalActor, action: TerminalAction) {
    await this.assertAvailable();
    const grant = await this.options.plugin.acquire(`terminal.${action}`).catch(() => {
      throw unavailable();
    });
    if (!this.active || grant.signal.aborted || !sameActor(actor, grant.owner)) throw unavailable();
    return grant;
  }
  private async assertGrant(grant: TerminalPluginUse) {
    await grant.assert().catch(() => {
      throw unavailable();
    });
    if (!this.active || grant.signal.aborted) throw unavailable();
  }
  private async authorizeLive(live: Live, action: TerminalAction) {
    try {
      await live.authority.validate();
      const grant = await this.acquire(live.actor, action);
      // Re-enabling or replacing the package cannot transfer a running PTY or its scrollback.
      if (!sameInstallation(live.grant, grant)) throw unavailable();
      return grant;
    } catch (error) {
      await this.stop(live).catch(() => undefined);
      throw error;
    }
  }
  async environment(
    actor: TerminalActor,
    target: TerminalTarget
  ): Promise<UserTerminalEnvironment> {
    const grant = await this.acquire(actor, 'environment');
    try {
      await import('node-pty');
    } catch {
      throw new UserTerminalError(
        'terminal_native_unavailable',
        '当前平台的终端运行组件不可用。',
        503
      );
    }
    const authority = await this.options.authorize(actor, target);
    const shells = await discoverShells();
    await authority.validate();
    await this.assertGrant(grant);
    return {
      available: shells.length > 0,
      directory: authority.directory,
      shells,
      ...(shells.length ? {} : { reason: '未发现可用的 shell。' })
    };
  }
  async list(actor: TerminalActor, target: TerminalTarget) {
    const grant = await this.acquire(actor, 'list');
    await this.options.authorize(actor, target);
    await this.assertGrant(grant);
    return {
      terminals: [...this.live.values()]
        .filter(
          (l) =>
            sameInstallation(l.grant, grant) &&
            l.info.state !== 'closed' &&
            l.info.sessionId === target.sessionId &&
            l.info.projectId === target.projectId
        )
        .map((l) => ({ ...l.info }))
    };
  }
  create(actor: TerminalActor, input: TerminalTarget & { requestKey: string; shell: string }) {
    const key = `${actor.ownerId}:${input.requestKey}`;
    const fingerprint = JSON.stringify([input.sessionId, input.projectId, input.shell]);
    const prior = this.requests.get(key);
    if (prior) {
      if (prior.fingerprint !== fingerprint)
        throw new UserTerminalError('terminal_request_conflict', '此创建请求已用于另一终端。');
      return prior.pending.then(async (info) => {
        const current = this.live.get(info.id);
        if (!current || !sameActor(current.actor, actor) || current.info.state === 'closed')
          throw new UserTerminalError('terminal_closed', '该创建请求的终端已结束，请新建终端。');
        await this.authorizeLive(current, 'create');
        return { ...current.info };
      });
    }
    if (this.requests.size >= 2048)
      throw new UserTerminalError(
        'terminal_request_limit',
        '本次宿主的创建请求已达上限，请重新启动宿主。',
        429
      );
    const pending = this.allocate(actor, input);
    // Failed starts also retain their reservation: an uncertain retry cannot execute twice.
    this.requests.set(key, { fingerprint, pending });
    return pending;
  }
  private async allocate(
    actor: TerminalActor,
    input: TerminalTarget & { shell: string }
  ): Promise<UserTerminalInfo> {
    const grant = await this.acquire(actor, 'create');
    const authority = await this.options.authorize(actor, input);
    const shells = await discoverShells();
    if (!shells.some((s) => s.path === input.shell))
      throw new UserTerminalError('terminal_shell_unavailable', '所选 shell 不可用，请重新选择。');
    const { spawn } = await import('node-pty');
    await authority.validate();
    await this.assertGrant(grant);
    // Recheck after awaits, then allocate synchronously so concurrent requests share this quota.
    if (!this.active || grant.signal.aborted) throw unavailable();
    if ([...this.live.values()].filter((l) => l.info.state !== 'closed').length >= 8)
      throw new UserTerminalError(
        'terminal_limit',
        '最多保留 8 个终端，请先关闭不再使用的终端。',
        429
      );
    const shellName = basename(input.shell);
    // Explicit OS process inputs only; application secrets never reach the PTY.
    const inherited = {
      PATH: process.env.PATH,
      HOME: process.env.HOME,
      USER: process.env.USER,
      LOGNAME: process.env.LOGNAME,
      SHELL: process.env.SHELL,
      LANG: process.env.LANG,
      LC_ALL: process.env.LC_ALL,
      LC_CTYPE: process.env.LC_CTYPE,
      TMPDIR: process.env.TMPDIR,
      TEMP: process.env.TEMP,
      TMP: process.env.TMP,
      SystemRoot: process.env.SystemRoot,
      WINDIR: process.env.WINDIR,
      USERPROFILE: process.env.USERPROFILE,
      APPDATA: process.env.APPDATA,
      LOCALAPPDATA: process.env.LOCALAPPDATA,
      COMSPEC: process.env.COMSPEC,
      PATHEXT: process.env.PATHEXT
    };
    const env: Record<string, string> = {};
    for (const [key, value] of Object.entries(inherited)) {
      if (value) env[key] = value;
    }
    env.TERM = 'xterm-256color';
    if (this.options.homeDirectory) env.HOME = this.options.homeDirectory;
    const pty = spawn(
      input.shell,
      /^(pwsh|powershell)(\.exe)?$/i.test(shellName)
        ? ['-NoLogo']
        : process.platform === 'win32'
          ? []
          : ['-i'],
      { name: 'xterm-256color', cwd: authority.directory, env, cols: 80, rows: 24 }
    );
    const screen = new headless.Terminal({
      cols: 80,
      rows: 24,
      scrollback: 500,
      allowProposedApi: true
    });
    const serializer = new SerializeAddon();
    screen.loadAddon(serializer);
    const info: UserTerminalInfo = {
      id: newEntityId(),
      title: `终端 · ${shellName}`,
      shell: input.shell,
      directory: authority.directory,
      ...(input.sessionId ? { sessionId: input.sessionId } : {}),
      ...(input.projectId ? { projectId: input.projectId } : {}),
      state: 'running',
      exitCode: null,
      cols: 80,
      rows: 24
    };
    const live: Live = {
      actor,
      grant,
      info,
      authority,
      pty,
      screen,
      serializer,
      sequence: 0,
      frames: [],
      bytes: 0,
      flush: Promise.resolve(),
      pendingBytes: 0,
      lease: null,
      leaseUntil: 0,
      processes: new Map(),
      operationQueue: Promise.resolve(),
      processTrackingInitialized: false
    };
    this.live.set(info.id, live);
    // The authoritative emulator answers terminal protocol queries immediately, even
    // while no browser is attached. Observers must never replay these replies as input.
    screen.onData((data) => {
      if (!grant.signal.aborted && live.info.state === 'running') pty.write(data);
    });
    pty.onData((data) => {
      if (grant.signal.aborted) return;
      live.pendingBytes += Buffer.byteLength(data);
      if (live.pendingBytes > 131072) pty.pause();
      live.flush = live.flush.then(
        () =>
          new Promise<void>((resolve) =>
            screen.write(data, () => {
              live.sequence++;
              live.frames.push({ sequence: live.sequence, data });
              live.bytes += Buffer.byteLength(data);
              while (live.bytes > 262144 && live.frames.length)
                live.bytes -= Buffer.byteLength(live.frames.shift()!.data);
              live.pendingBytes -= Buffer.byteLength(data);
              if (live.pendingBytes < 65536 && live.info.state === 'running') pty.resume();
              resolve();
            })
          )
      );
    });
    pty.onExit(({ exitCode }) => {
      live.info.exitCode = exitCode;
      if (live.info.state === 'running') live.info.state = 'exited';
      live.lease = null;
    });
    try {
      live.startupSnapshot = observeProcesses(live, true);
      await live.startupSnapshot;
      delete live.startupSnapshot;
      live.processTrackingInitialized = true;
      await this.audit(live, 'created');
      await authority.validate();
      await this.assertGrant(grant);
    } catch (error) {
      await this.stop(live).catch(() => undefined);
      throw error;
    }
    return { ...info };
  }
  async operate(
    actor: TerminalActor,
    id: string,
    operation: TerminalOperation
  ): Promise<UserTerminalFrame | { lease: string | null } | { info: UserTerminalInfo }> {
    const live = this.live.get(id);
    if (!live || !sameActor(live.actor, actor))
      throw new UserTerminalError(
        'terminal_not_found',
        '终端已不可用，宿主重启后请明确新建。',
        404
      );
    const pending = live.operationQueue.then(() => this.perform(live, operation));
    live.operationQueue = pending.catch(() => undefined);
    return pending;
  }
  private async perform(
    live: Live,
    operation: TerminalOperation
  ): Promise<UserTerminalFrame | { lease: string | null } | { info: UserTerminalInfo }> {
    // Cleanup remains possible after resource authorization is withdrawn, but never for another account.
    if (operation.action === 'close' || operation.action === 'detach') {
      if (operation.action === 'close') await this.stop(live);
      else if (live.lease === operation.lease) live.lease = null;
      return { info: { ...live.info } };
    }
    if (operation.action === 'read') await live.flush;
    const grant = await this.authorizeLive(live, operation.action);
    if (!this.active || grant.signal.aborted || live.grant.signal.aborted) throw unavailable();
    switch (operation.action) {
      case 'read': {
        const writable =
          !!operation.lease &&
          live.lease === operation.lease &&
          live.leaseUntil > Date.now() &&
          live.info.state === 'running';
        if (writable) live.leaseUntil = Date.now() + 15000;
        const incremental =
          operation.after !== undefined &&
          operation.after <= live.sequence &&
          operation.after >= (live.frames[0]?.sequence ?? live.sequence + 1) - 1;
        return {
          info: { ...live.info },
          sequence: live.sequence,
          writable,
          frame:
            operation.after === live.sequence
              ? null
              : incremental
                ? {
                    type: 'data',
                    data: live.frames
                      .filter((f) => f.sequence > operation.after!)
                      .map((f) => f.data)
                      .join('')
                  }
                : {
                    type: 'snapshot',
                    data: live.finalScreen ?? live.serializer.serialize({ scrollback: 500 })
                  }
        };
      }
      case 'attach': {
        if (live.info.state !== 'running') return { lease: null };
        if (live.lease && live.leaseUntil > Date.now() && !operation.takeControl)
          return { lease: null };
        await this.audit(live, operation.takeControl ? 'control-taken' : 'control-attached');
        await this.assertGrant(grant);
        if (!this.active || live.info.state !== 'running') return { lease: null };
        live.lease = randomBytes(32).toString('hex');
        live.leaseUntil = Date.now() + 15000;
        return { lease: live.lease };
      }
      case 'write': {
        this.assertControl(live, operation.lease);
        if (Buffer.byteLength(operation.data) > 16384)
          throw new UserTerminalError('terminal_input_limit', '输入过长，未发送。', 413);
        live.pty.write(operation.data);
        break;
      }
      case 'resize': {
        this.assertControl(live, operation.lease);
        live.pty.resize(operation.cols, operation.rows);
        await live.flush;
        await this.assertGrant(grant);
        live.screen.resize(operation.cols, operation.rows);
        live.info.cols = operation.cols;
        live.info.rows = operation.rows;
        // Invalidate incrementals after geometry changes; each observer must resnapshot.
        live.sequence++;
        live.frames = [];
        live.bytes = 0;
        break;
      }
      case 'rename':
        await this.audit(live, 'renamed');
        await this.assertGrant(grant);
        live.info.title = operation.title;
        break;
    }
    return { info: { ...live.info } };
  }
  private assertControl(live: Live, lease: string) {
    if (
      live.info.state !== 'running' ||
      !live.lease ||
      live.lease !== lease ||
      live.leaseUntil <= Date.now()
    )
      throw refused();
    live.leaseUntil = Date.now() + 15000;
  }
  private stop(live: Live): Promise<void> {
    if (live.info.state === 'closed') return Promise.resolve();
    if (live.stopping) return live.stopping;
    live.lease = null;
    live.info.state = 'closing';
    const pendingSweep = this.inFlightSweepSnapshot;
    live.stopping = (async () => {
      try {
        // Stop may arrive before the first process table has recorded the shell's birth time.
        await live.startupSnapshot?.catch(() => undefined);
        // An audit storage failure must never prevent revocation/process cleanup.
        const auditError = await this.audit(live, 'close-requested').then(
          () => null,
          (error) => error
        );
        await terminateTree(live, async () => {
          await pendingSweep?.catch(() => undefined);
        });
        await live.flush;
        if (live.finalScreen === undefined)
          live.finalScreen = live.serializer.serialize({ scrollback: 500 });
        if (auditError) throw auditError;
        live.info.state = 'closed';
        await this.audit(live, 'closed');
        live.screen.dispose();
        live.frames = [];
        live.bytes = 0;
        const closed = [...this.live.values()].filter((item) => item.info.state === 'closed');
        for (const old of closed.slice(0, Math.max(0, closed.length - 30)))
          this.live.delete(old.info.id);
      } catch {
        live.info.state = 'close-failed';
        await this.audit(live, 'close-unconfirmed').catch(() => undefined);
        throw new UserTerminalError('terminal_close_unconfirmed', '结束进程尚未确认，请重试。');
      } finally {
        delete live.stopping;
      }
    })();
    return live.stopping;
  }
  private async releaseAll() {
    const results = await Promise.allSettled(
      [...this.live.values()].map(async (live) => {
        await this.stop(live);
        this.live.delete(live.info.id);
      })
    );
    if (results.some((r) => r.status === 'rejected'))
      throw new UserTerminalError('terminal_cleanup_failed', '有终端进程尚未确认结束。');
  }
  async dispose() {
    this.active = false;
    this.unsubscribe?.();
    clearInterval(this.timer);
    await this.releaseAll();
  }
}
async function discoverShells() {
  const preferred =
    process.platform === 'win32'
      ? (process.env.COMSPEC ??
        (process.env.SystemRoot ? join(process.env.SystemRoot, 'System32', 'cmd.exe') : undefined))
      : userInfo().shell || '/bin/sh';
  const candidates =
    process.platform === 'win32'
      ? [preferred, 'pwsh.exe', 'powershell.exe', 'cmd.exe']
      : [preferred, '/bin/zsh', '/bin/bash', '/bin/sh', 'fish'];
  const shells: { path: string; name: string }[] = [];
  for (const candidate of candidates) {
    if (!candidate) continue;
    const paths = isAbsolute(candidate)
      ? [candidate]
      : (process.env.PATH ?? '').split(delimiter).map((dir) => join(dir, candidate));
    for (const path of paths) {
      try {
        await access(path, constants.X_OK);
        if (!(await stat(path)).isFile()) continue;
        const canonical = await realpath(path);
        if (!shells.some((s) => s.path === canonical))
          shells.push({ path: canonical, name: basename(path) });
        break;
      } catch {
        /* Unavailable candidate, no silent execution fallback. */
      }
    }
  }
  return shells;
}
const execute = promisify(execFile);
function exists(pid: number) {
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return (e as NodeJS.ErrnoException).code !== 'ESRCH';
  }
}
type ProcessRow = { pid: number; parent: number; birth: string };
async function processSnapshot(): Promise<ProcessRow[]> {
  const { stdout } = await execute('/bin/ps', ['-axo', 'pid=,ppid=,lstart='], { timeout: 3000 });
  return stdout
    .trim()
    .split('\n')
    .flatMap((line) => {
      const match = /^\s*(\d+)\s+(\d+)\s+(.+)$/.exec(line);
      return match
        ? [{ pid: Number(match[1]), parent: Number(match[2]), birth: match[3]!.trim() }]
        : [];
    });
}
async function observeProcesses(live: Live, initial = false) {
  if (process.platform === 'win32') return;
  applyProcessSnapshot(live, await processSnapshot(), initial);
}
function applyProcessSnapshot(live: Live, rows: readonly ProcessRow[], initial: boolean) {
  if (initial) {
    const root = rows.find((row) => row.pid === live.pty.pid);
    if (root) live.processes.set(root.pid, root.birth);
  }
  for (const [pid, birth] of live.processes)
    if (!rows.some((row) => row.pid === pid && row.birth === birth)) live.processes.delete(pid);
  let changed = true;
  while (changed) {
    changed = false;
    for (const row of rows)
      if (live.processes.has(row.parent) && !live.processes.has(row.pid)) {
        live.processes.set(row.pid, row.birth);
        changed = true;
      }
  }
}
function addDescendantsFromSnapshot(
  live: Live,
  rows: readonly ProcessRow[],
  knownParents: ReadonlyMap<number, string>
) {
  const lineage = new Map(knownParents);
  for (const [pid, birth] of live.processes) lineage.set(pid, birth);
  let changed = true;
  while (changed) {
    changed = false;
    for (const row of rows) {
      if (!lineage.has(row.parent) || live.processes.has(row.pid)) continue;
      live.processes.set(row.pid, row.birth);
      lineage.set(row.pid, row.birth);
      changed = true;
    }
  }
}
async function terminateTree(live: Live, settlePendingSweep?: () => Promise<void>) {
  if (process.platform === 'win32') {
    if (live.info.exitCode === null && exists(live.pty.pid))
      await execute('taskkill', ['/pid', String(live.pty.pid), '/T', '/F'], { timeout: 5000 });
    if (live.info.exitCode === null) live.pty.kill();
    // ConPTY teardown is asynchronous: taskkill returns before the kernel
    // reaps the tree and before the PTY exit event fires, so the receipts are
    // polled with generous budgets. The previous fixed 100ms wait turned
    // routine closes into 「结束进程尚未确认」 failures.
    for (let waited = 0; live.info.exitCode === null && exists(live.pty.pid); waited += 100) {
      if (waited >= 2000) throw new Error('process_cleanup_unconfirmed');
      await delay(100);
    }
  } else {
    // Include job-control groups, not just the shell's foreground group.
    await observeProcesses(live);
    let sweepSettled = false;
    for (;;) {
      for (const signal of ['SIGTERM', 'SIGKILL'] as const) {
        if (!live.processes.size) break;
        const current = await processSnapshot();
        for (const [pid, birth] of [...live.processes].reverse()) {
          if (!current.some((row) => row.pid === pid && row.birth === birth)) continue;
          try {
            process.kill(pid, signal);
          } catch (e) {
            if ((e as NodeJS.ErrnoException).code !== 'ESRCH') throw e;
          }
        }
        await delay(signal === 'SIGTERM' ? 250 : 100);
        await observeProcesses(live);
        if (!live.processes.size) break;
      }
      if (sweepSettled || !settlePendingSweep) break;
      await settlePendingSweep();
      sweepSettled = true;
      if (!live.processes.size) break;
    }
  }
  if (live.processes.size) throw new Error('process_cleanup_unconfirmed');
  // A missing/reused process table entry is not an exit receipt from our PTY.
  // ConPTY exit events commonly lag the kill on Windows; poll instead of the
  // fixed 500ms budget that failed most closes.
  for (let waited = 0; live.info.exitCode === null && waited < 4000; waited += 50) await delay(50);
  if (live.info.exitCode === null) throw new Error('pty_exit_unconfirmed');
}
