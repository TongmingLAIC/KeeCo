import { ProjectWorkspaceRecovery } from './project-workspace-recovery.js';
import {
  WORKSPACE_IGNORED_ENTRIES,
  reservedWorkspacePath,
  workspacePathFilter
} from './project-workspace-paths.js';
export { WORKSPACE_IGNORED_ENTRIES } from './project-workspace-paths.js';
import { spawn, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { newEntityId } from '@keeco/ids';
import { truncateText } from '@keeco/contracts/utf8';
import {
  lstat,
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  realpath,
  rm,
  rmdir,
  stat,
  writeFile
} from 'node:fs/promises';
import path from 'node:path';
import type { Pool } from 'pg';
import { postgresEngine } from '@keeco/storage';
import { acquireProjectWorkspaceLock } from './project-workspace-lock.js';
import {
  pgProjectFiles,
  pgProjects,
  type ProjectWorkspaceFileStore,
  SqlProjectExecutions,
  isTextContent,
  ProjectGitIndex,
  ProjectGitBranches,
  ProjectGitOperation,
  type ProjectGitIndexPort,
  ProjectError,
  ownedSessionProjectFile,
  readOwnedProject,
  recordProjectWorkspaceState,
  type ProjectActor
} from '@keeco/plugins/sessions';
import {
  type ProjectRecoveryFile,
  type ProjectRecoveryResolve,
  parseProjectGitStatus,
  projectFilePathSchema,
  type ProjectGitConflictResolve,
  type ProjectGitOperationAction,
  type ProjectGitIndexUpdate,
  type ProjectGitBranchChange,
  type ProjectGitCommit,
  type ProjectGitChange
} from '@keeco/contracts';
import {
  projectExecutionQuerySchema,
  type ProjectExecutionQuery,
  type ProjectExecutionRecord,
  type ProjectExecutionReview
} from '@keeco/contracts';
import {
  cleanupProjectSandboxes,
  createProjectSandbox,
  createProjectSandboxSession,
  type ProjectSandboxSession,
  ProjectSandboxError,
  DEFAULT_PROJECT_IMAGE
} from './project-sandbox.js';

/**
 * Per-project on-disk execution workspaces (Phase 3, work packages 3–4).
 *
 * The database (project_files) stays the file-content authority; the workspace
 * directory is a materialized execution surface. Before a command the tree is
 * brought in sync with the database; after the command, process-side changes
 * are written back through the same per-path version CAS the file tools use,
 * and files the database moved meanwhile surface as conflicts, never silent
 * overwrites. The whole prepare→run→sync-back sequence holds a PG advisory
 * lock on a dedicated connection so commands for one project serialize, while
 * model-facing file tools keep their own transactional safety.
 */

/** Internal sidecar directory holding the materialization manifest. */
const SIDECAR = '.keeco';
class GitSandboxCleanupError extends ProjectSandboxError {}
const manifestPathFor = (directory: string) => `${directory}.manifest.json`;
/** Walk cap: a workspace larger than this reports scan truncation honestly. */
const WALK_ENTRY_CAP = 5_000;
/** Kill grace between SIGTERM and SIGKILL for a timed-out/canceled tree. */
/** Max advisory-lock wait before giving up with a busy error. */

export interface WorkspaceSyncReport {
  changed: string[];
  created: string[];
  removed: string[];
  createdDirectories: string[];
  removedDirectories: string[];
  conflicts: Array<{
    path: string;
    reason: 'database_moved' | 'unknown_base';
    databaseVersion?: number;
  }>;
  skippedOversized: string[];
  skippedInvalid: string[];
  rejected: Array<{ path: string; reason: string }>;
  ignoredNew: number;
  scanTruncated: boolean;
}

export interface OutputSegment {
  text: string;
  totalBytes: number;
  truncated: boolean;
}

export interface CommandOutcome {
  argv: string[];
  exitCode: number | null;
  signal: string | null;
  timedOut: boolean;
  canceled: boolean;
  durationMs: number;
  stdout: OutputSegment;
  stderr: OutputSegment;
}

export interface CommandFact {
  command: string;
  exitCode: number | null;
}

export interface RunCommandOptions {
  cwd?: string;
  timeoutMs?: number;
  /** Record this invocation as the project's last command fact. */
  record?: boolean;
  signal?: AbortSignal;
  /** Extra env (git identity); merged over the whitelist, never replacing it. */
  env?: NodeJS.ProcessEnv;
}

const emptySegment = (): OutputSegment => ({ text: '', totalBytes: 0, truncated: false });

/** Decode a captured edge, retreating at most one UTF-8 character if the cut split it. */
const decodeOutputEdge = (
  bytes: Buffer,
  edge: 'head' | 'tail'
): { text: string; bytes: number } => {
  const decoder = new TextDecoder('utf-8', { fatal: true });
  for (let trimmed = 0; trimmed <= 3; trimmed += 1) {
    const start = edge === 'tail' ? Math.min(trimmed, bytes.length) : 0;
    const end = edge === 'head' ? Math.max(0, bytes.length - trimmed) : bytes.length;
    try {
      return { text: decoder.decode(bytes.subarray(start, end)), bytes: end - start };
    } catch {
      // The capture boundary landed inside a multi-byte character.
    }
  }
  return { text: bytes.toString('utf8'), bytes: bytes.length };
};

/** Honest head+tail output capture: never pretend truncated output is complete. */
export class OutputCollector {
  private head: Buffer[] = [];
  private headBytes = 0;
  private tail: Buffer[] = [];
  private tailBytes = 0;
  totalBytes = 0;

  constructor(
    private readonly headCap: number,
    private readonly tailCap: number
  ) {}

  push(chunk: Buffer): void {
    this.totalBytes += chunk.length;
    if (this.headBytes < this.headCap) {
      const length = Math.min(chunk.length, this.headCap - this.headBytes);
      this.head.push(Buffer.from(chunk.subarray(0, length)));
      this.headBytes += length;
      chunk = chunk.subarray(length);
    }
    if (chunk.length === 0 || this.tailCap === 0) return;
    this.tail.push(Buffer.from(chunk.subarray(-this.tailCap)));
    this.tailBytes += this.tail[this.tail.length - 1]!.length;
    while (this.tailBytes > this.tailCap) {
      const first = this.tail[0]!;
      const dropped = Math.min(first.length, this.tailBytes - this.tailCap);
      if (dropped === first.length) this.tail.shift();
      else this.tail[0] = Buffer.from(first.subarray(dropped));
      this.tailBytes -= dropped;
    }
  }

  finish(): OutputSegment {
    const head = Buffer.concat(this.head);
    const tail = Buffer.concat(this.tail);
    if (this.totalBytes <= this.headBytes + this.tailBytes)
      return {
        text: Buffer.concat([head, tail]).toString('utf8'),
        totalBytes: this.totalBytes,
        truncated: false
      };
    const headPart = decodeOutputEdge(head, 'head');
    const tailPart = decodeOutputEdge(tail, 'tail');
    const kept = headPart.bytes + tailPart.bytes;
    return {
      text: `${headPart.text}\n…[输出超出上限，已截断中间 ${this.totalBytes - kept} 字节]…\n${tailPart.text}`,
      totalBytes: this.totalBytes,
      truncated: true
    };
  }
}

/** argv must be a real array of non-empty strings — no shell string is ever accepted. */
export function validateCommandArgv(
  command: unknown
): { ok: true; argv: string[] } | { ok: false; reason: string } {
  if (!Array.isArray(command) || command.length === 0 || command.length > 64)
    return { ok: false, reason: '命令必须是 1–64 个参数的数组。' };
  for (const part of command) {
    if (typeof part !== 'string' || part.length === 0 || part.length > 2_000)
      return { ok: false, reason: '每个命令参数必须是 1–2000 字符的字符串。' };
    if (part.includes('\0')) return { ok: false, reason: '命令参数不允许包含空字节。' };
  }
  return { ok: true, argv: command as string[] };
}

/** Whitelisted environment: workspace paths plus what tools need to run at
 * all. Nothing is forwarded from the host process implicitly — host facts are
 * service configuration (YAML), and explicit per-command variables are merged
 * by the caller via options.env. */
export function buildCommandEnv(workspaceHome: string, workspaceTmp: string): NodeJS.ProcessEnv {
  return {
    PATH: '/usr/local/bin:/usr/bin:/bin',
    LANG: 'C.UTF-8',
    TERM: 'dumb',
    HOME: workspaceHome,
    TMPDIR: workspaceTmp,
    TEMP: workspaceTmp,
    TMP: workspaceTmp,
    KEECO_WORKSPACE: '1',
    GIT_CONFIG_COUNT: '1',
    GIT_CONFIG_KEY_0: 'safe.directory',
    GIT_CONFIG_VALUE_0: '/workspace'
  };
}

const GIT_PORT_CONFIG_ENTRIES: readonly (readonly [string, string])[] = [
  ['core.fsmonitor', 'false'],
  ['submodule.recurse', 'false'],
  ['gc.auto', '0'],
  ['maintenance.auto', 'false'],
  ['core.untrackedCache', 'false'],
  ['core.splitIndex', 'false'],
  ['color.ui', 'false'],
  ['core.hooksPath', '/dev/null'],
  ['core.pager', 'cat'],
  ['core.sshCommand', 'false'],
  ['core.askPass', 'false'],
  ['credential.helper', ''],
  ['commit.gpgSign', 'false'],
  ['tag.gpgSign', 'false'],
  ['log.showSignature', 'false'],
  ['gpg.program', 'false'],
  ['gpg.openpgp.program', 'false'],
  ['gpg.x509.program', 'false'],
  ['gpg.ssh.program', 'false'],
  ['gpg.ssh.defaultKeyCommand', 'false']
];

function buildGitPortConfigEnv(): Record<string, string> {
  // Index 0 is reserved for safe.directory=/workspace in buildCommandEnv.
  const env: Record<string, string> = {
    GIT_CONFIG_COUNT: String(1 + GIT_PORT_CONFIG_ENTRIES.length)
  };
  GIT_PORT_CONFIG_ENTRIES.forEach(([key, value], index) => {
    env[`GIT_CONFIG_KEY_${index + 1}`] = key;
    env[`GIT_CONFIG_VALUE_${index + 1}`] = value;
  });
  return env;
}

export const GIT_PORT_CONFIG_ENV: Readonly<Record<string, string>> = buildGitPortConfigEnv();

const UNSUPPORTED_BASE_GIT_CONFIG_KEY =
  /^(?:filter\.|include\.|includeif\.|extensions\.worktreeconfig|core\.attributesfile)/is;
const UNSUPPORTED_DRIVER_GIT_CONFIG_KEY =
  /^(?:diff\.external$|diff\..*\.(?:command|external|textconv)$|merge\..*\.driver$)/is;

export function hasUnsupportedLocalGitConfig(
  nullDelimitedConfig: string,
  options?: { allowDiffMergeDrivers?: boolean }
): boolean {
  return nullDelimitedConfig.split('\0').some((entry) => {
    const key = entry.split('\n')[0] ?? '';
    if (!key) return false;
    if (UNSUPPORTED_BASE_GIT_CONFIG_KEY.test(key)) return true;
    if (!options?.allowDiffMergeDrivers && UNSUPPORTED_DRIVER_GIT_CONFIG_KEY.test(key)) return true;
    return false;
  });
}

function killTree(childPid: number, signal: 'SIGTERM' | 'SIGKILL'): void {
  if (process.platform === 'win32') {
    spawnSync('taskkill', ['/pid', String(childPid), '/T', '/F'], { stdio: 'ignore' });
    return;
  }
  try {
    process.kill(-childPid, signal);
  } catch {
    try {
      process.kill(childPid, signal);
    } catch {
      /* already gone */
    }
  }
}

interface ManifestEntry {
  version: number;
  digest: string;
}
type WorkspaceDirectory = import('@keeco/session').ProjectTreeDirectory;
type DirectoryManifestEntry = WorkspaceDirectory & { kind: 'directory' };
type Manifest = Record<string, ManifestEntry | DirectoryManifestEntry>;
const isDirectoryEntry = (entry: Manifest[string] | undefined): entry is DirectoryManifestEntry =>
  !!entry && 'kind' in entry && entry.kind === 'directory';
const pathDepth = (value: string) => value.split('/').length;
const parentsFor = (manifest: Manifest, relative: string): WorkspaceDirectory[] =>
  Object.entries(manifest).flatMap(([parent, entry]) =>
    isDirectoryEntry(entry) && relative.startsWith(`${parent}/`) ? [entry] : []
  );

const digestBytes = (content: Buffer) => createHash('sha256').update(content).digest('hex');
const executionSourceDigest = (entries: [string, string][]) =>
  digestBytes(
    Buffer.from(
      JSON.stringify(
        entries
          .filter(([name]) => !reservedWorkspacePath(name))
          .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
      )
    )
  );

function ignoredEntry(name: string): boolean {
  return name === '.git' || name === SIDECAR || WORKSPACE_IGNORED_ENTRIES.has(name);
}

// Legacy command-writable manifests only contribute ordinary path inventory.
const ignoredLegacyPath = workspacePathFilter([]);

/** Workspace directory for one project; id segments are server-generated ids. */
export function projectWorkspaceDirectory(
  base: string,
  tenantId: string,
  projectId: string
): string {
  for (const segment of [tenantId, projectId])
    if (!/^[a-f0-9-]{8,64}$/u.test(segment))
      throw new Error(`project_workspace_invalid_segment: ${segment}`);
  return path.resolve(base, tenantId, projectId);
}

/** A validated relative path (or '' = root), plus its resolved absolute form under root. */
function resolveInside(
  root: string,
  relative: string
): { relative: string; absolute: string } | null {
  const normalized = relative.replaceAll('\\', '/').replace(/^\/+/u, '').replace(/\/+$/u, '');
  if (normalized && !projectFilePathSchema.safeParse(normalized).success) return null;
  const absolute = path.resolve(root, normalized);
  if (absolute !== root && !absolute.startsWith(root + path.sep)) return null;
  return { relative: normalized, absolute };
}

export interface WorkspaceSession {
  /** Absolute materialized project directory the command runs in. */
  directory: string;
  sourceDigest?: string;
  runCommand(argv: string[], options?: RunCommandOptions): Promise<CommandOutcome>;
  lastCommand: CommandFact | null;
}

export interface ProjectWorkspaceManagerOptions {
  directory: string;
  commandTimeoutMs?: number;
  commandOutputBytes?: number;
  sandboxImage?: string;
}

/** Call only while no project process is alive; never follow a process-created link. */
async function assertSafePath(root: string, target: string): Promise<void> {
  const relative = path.relative(root, target);
  if (relative.startsWith('..') || path.isAbsolute(relative))
    throw new Error('project_workspace_unsafe_path');
  let current = root;
  for (const segment of ['', ...relative.split('/').filter(Boolean)]) {
    if (segment) current = path.join(current, segment);
    try {
      const info = await lstat(current);
      if (info.isSymbolicLink() || (!info.isDirectory() && (!info.isFile() || info.nlink > 1)))
        throw new Error(
          'project_workspace_unsafe_path: 符号链接、硬链接或特殊文件不能用于文件同步。'
        );
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return;
      throw error;
    }
  }
}

/** True when a usable git is on PATH (checked once per process, cached). */
let gitAvailable: boolean | null = null;
export function workspaceGitAvailable(): boolean {
  if (gitAvailable === null) {
    try {
      const probe = spawnSync('git', ['--version'], { timeout: 5_000, stdio: 'ignore' });
      gitAvailable = probe.status === 0;
    } catch {
      gitAvailable = false;
    }
  }
  return gitAvailable;
}

export class ProjectWorkspaceManager {
  static forPostgres(pool: Pool, options: ProjectWorkspaceManagerOptions) {
    return new ProjectWorkspaceManager(pool, options, pgProjectFiles(pool));
  }
  private readonly executions: SqlProjectExecutions;
  private readonly projects: ReturnType<typeof pgProjects>;
  private readonly timeoutMs: number;
  private readonly outputBytes: number;

  constructor(
    private readonly pool: Pool,
    private readonly options: ProjectWorkspaceManagerOptions,
    private readonly files: ProjectWorkspaceFileStore
  ) {
    const projects = (this.projects = pgProjects(pool));
    this.executions = new SqlProjectExecutions(
      postgresEngine(pool, { detached: true }),
      async (actor, projectId) => (await readOwnedProject(projects, actor, projectId)) !== null
    );
    this.timeoutMs = options.commandTimeoutMs ?? 180_000;
    this.outputBytes = options.commandOutputBytes ?? 65_536;
  }

  /** Resolves the owned project for a session, or throws the honest reason. */
  async resolveOwnedProject(
    actor: ProjectActor,
    sessionId: string
  ): Promise<{ projectId: string; lifecycle: 'active' | 'archived' }> {
    const resolved = await ownedSessionProjectFile(this.projects, actor, sessionId);
    if (resolved === null || 'unavailable' in resolved)
      throw new Error(
        resolved === null
          ? 'project_session_required: 会话未关联你的项目。'
          : 'projects_unavailable: 项目服务等待更新。'
      );
    if (resolved.lifecycle !== 'active')
      throw new Error('project_archived: 项目已归档，恢复后才能运行命令。');
    return resolved;
  }

  /**
   * Serializes prepare→work→sync-back for one project under an advisory lock
   * held on a dedicated connection for the whole span. The workspace state row
   * is refreshed from git (when available) after sync-back.
   */
  async withWorkspace<T>(
    actor: ProjectActor,
    projectId: string,
    work: (session: WorkspaceSession) => Promise<T>,
    signal?: AbortSignal,
    settled?: (value: T, sync: WorkspaceSyncReport) => Promise<void>
  ): Promise<{ value: T; sync: WorkspaceSyncReport }> {
    const project = await readOwnedProject(this.projects, actor, projectId);
    if (!project) throw new ProjectError('project_denied', '项目不存在或不可访问。');
    if (project.lifecycle !== 'active')
      throw new ProjectError('project_archived', '项目已归档，恢复后才能操作执行工作区。');
    const directory = projectWorkspaceDirectory(this.options.directory, actor.tenantId, projectId);
    const lockKey = `keeco-project-workspace:${actor.tenantId}:${projectId}`;
    const lock = await acquireProjectWorkspaceLock(this.pool, lockKey, signal ? { signal } : {});
    if (!lock) throw new ProjectError('project_unavailable', '项目执行工作区暂不可用。');
    try {
      // Ownership/lifecycle may have changed while waiting behind another command.
      const currentProject = await readOwnedProject(this.projects, actor, projectId);
      if (!currentProject) throw new ProjectError('project_denied', '项目不存在或不可访问。');
      if (currentProject.lifecycle !== 'active')
        throw new ProjectError('project_archived', '项目已归档，恢复后才能操作执行工作区。');
      await assertSafePath(path.resolve(this.options.directory), directory);
      await mkdir(directory, { recursive: true });
      await cleanupProjectSandboxes(await realpath(directory));
      await this.executions.interrupt(actor, projectId);
      signal?.throwIfAborted();
      await this.recoverInterruptedWorkspace(directory);
      await this.recovery(directory).requireResolved();
      const manifest = await this.materialize(actor, projectId, directory);
      const session: WorkspaceSession = {
        directory,
        sourceDigest: executionSourceDigest(
          Object.entries(manifest).map(([name, entry]) => [
            name,
            isDirectoryEntry(entry) ? 'directory' : entry.digest
          ])
        ),
        lastCommand: null,
        runCommand: (argv, runOptions) =>
          this.runCommand(directory, argv, {
            timeoutMs: this.timeoutMs,
            outputBytes: this.outputBytes,
            ...runOptions,
            ...(signal
              ? {
                  signal: runOptions?.signal ? AbortSignal.any([signal, runOptions.signal]) : signal
                }
              : {}),
            onRecord: (fact) => {
              session.lastCommand = fact;
            }
          })
      };
      await this.recovery(directory).beginExecution(manifest);
      const value = await work(session);
      const sync = await this.syncback(actor, projectId, directory, manifest);
      if (sync.scanTruncated)
        await this.recoverInterruptedWorkspace(directory, '执行结果未完整扫描，请核对文件变化');
      else await this.recovery(directory).finishExecution();
      await this.refreshState(actor, projectId, session.lastCommand);
      await settled?.(value, sync);
      return { value, sync };
    } finally {
      await lock.release();
    }
  }

  private async currentExecutionSource(actor: ProjectActor, projectId: string) {
    const snapshot = await this.files.snapshotForWorkspace(actor, projectId);
    return executionSourceDigest([
      ...snapshot.directories.map((entry) => [entry.path, 'directory'] as [string, string]),
      ...snapshot.files.map((entry) => [entry.path, digestBytes(entry.content)] as [string, string])
    ]);
  }

  async executionReview(
    actor: ProjectActor,
    projectId: string,
    signal?: AbortSignal,
    input: ProjectExecutionQuery = {}
  ): Promise<ProjectExecutionReview> {
    const query = projectExecutionQuerySchema.parse(input);
    // Checking the owner before touching a path prevents a guessed ID from causing cleanup.
    await this.executions.assertAccess(actor, projectId);
    const lock = await acquireProjectWorkspaceLock(
      this.pool,
      `keeco-project-workspace:${actor.tenantId}:${projectId}`,
      { wait: false, ...(signal ? { signal } : {}) }
    );
    if (lock) {
      try {
        const directory = projectWorkspaceDirectory(
          this.options.directory,
          actor.tenantId,
          projectId
        );
        await assertSafePath(path.resolve(this.options.directory), directory);
        try {
          await cleanupProjectSandboxes(await realpath(directory));
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
        }
        await this.executions.interrupt(actor, projectId);
      } finally {
        await lock.release();
      }
    }
    signal?.throwIfAborted();
    const sourceDigest = await this.currentExecutionSource(actor, projectId);
    const page = await this.executions.list(actor, projectId, query);
    return {
      sourceDigest,
      nextCursor: page.nextCursor,
      executionPolicy:
        '隔离容器执行；项目文件按版本条件回写，冲突或未完整同步的结果需另行核对。退出码只代表该命令的执行结果。',
      executions: page.executions.map((record) => ({
        ...record,
        sourceCurrent:
          record.sourceSnapshotVersion === 'managed-code-tree-v1'
            ? record.sourceDigest === sourceDigest
            : null
      }))
    };
  }

  async executeCommand(
    actor: ProjectActor,
    projectId: string,
    input: {
      sessionId: string;
      runId?: string;
      callId?: string;
      command: string[];
      cwd?: string;
      timeoutMs?: number;
      signal?: AbortSignal;
    }
  ): Promise<ProjectExecutionRecord> {
    if (Boolean(input.runId) !== Boolean(input.callId))
      throw new Error('trusted_execution_identity_required');
    let record: ProjectExecutionRecord | undefined;
    let created = false;
    const requestDigest = digestBytes(
      Buffer.from(
        JSON.stringify([
          projectId,
          input.sessionId,
          input.command,
          input.cwd ?? '',
          input.timeoutMs ?? this.timeoutMs
        ])
      )
    );
    try {
      await this.withWorkspace(
        actor,
        projectId,
        async (session) => {
          if (!session.sourceDigest) throw new Error('project_execution_source_required');
          const started = await this.executions.begin(
            actor,
            {
              id: newEntityId(),
              projectId,
              sessionId: input.sessionId,
              command: [...input.command],
              cwd: input.cwd ?? '',
              sourceDigest: session.sourceDigest,
              sourceSnapshotVersion: 'managed-code-tree-v1',
              excluded: [],
              status: 'running',
              startedAt: new Date().toISOString(),
              completedAt: null,
              result: null
            },
            requestDigest,
            input.runId && input.callId ? { runId: input.runId, callId: input.callId } : undefined
          );
          record = started.record;
          created = started.created;
          if (!created) return;
          const result = await session.runCommand(input.command, {
            ...(input.cwd ? { cwd: input.cwd } : {}),
            ...(input.timeoutMs === undefined ? {} : { timeoutMs: input.timeoutMs }),
            ...(input.signal ? { signal: input.signal } : {})
          });
          record.result = { ...result, image: this.options.sandboxImage ?? DEFAULT_PROJECT_IMAGE };
        },
        input.signal,
        async (_value, sync) => {
          if (!record) throw new Error('project_execution_receipt_missing');
          record.sourceCurrent =
            record.sourceSnapshotVersion === 'managed-code-tree-v1'
              ? record.sourceDigest === (await this.currentExecutionSource(actor, projectId))
              : null;
          if (!created) return;
          if (record.result) record.result.workspace = sync;
          record.status = 'completed';
          record.completedAt = new Date().toISOString();
          await this.executions.finish(actor, record);
        }
      );
    } catch (error) {
      if (created && record) {
        record.status = 'interrupted';
        record.completedAt = new Date().toISOString();
        record.error = '命令或项目同步结果未确认，请查看执行记录与待恢复文件；未自动重放。';
        await this.executions.finish(actor, record);
      }
      throw error;
    }
    if (!record) throw new Error('project_execution_receipt_missing');
    return record;
  }

  private recovery(directory: string) {
    return new ProjectWorkspaceRecovery(directory, (target) => assertSafePath(directory, target));
  }

  private async recoverInterruptedWorkspace(directory: string, reason?: string) {
    const recovery = this.recovery(directory);
    if (!(await recovery.hasExecution())) return;
    let tracked: string[];
    try {
      tracked = await this.trackedWorkspacePaths(directory);
    } catch (error) {
      // Fail closed when container teardown is unconfirmed so host paths are not scanned.
      if (error instanceof GitSandboxCleanupError) throw error;
      // A damaged/unavailable index must not hide command results or prevent
      // reviewing them. Preserve all bounded non-control content for a decision.
      await recovery.recoverExecution(
        () => false,
        '执行中断且无法核验 Git 跟踪文件，请核对保留内容'
      );
      return;
    }
    await recovery.recoverExecution(ignoredEntry, reason, tracked);
  }

  /** Read the current index after a command: a merge, branch switch or explicit
   * git add can introduce managed files absent from the database baseline. */
  private async trackedWorkspacePaths(directory: string): Promise<string[]> {
    try {
      await lstat(path.join(directory, '.git'));
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return [];
      throw error;
    }
    const result = await this.withGitPort(
      { directory, lastCommand: null },
      (port) => port.run(['ls-files', '--cached', '-z']),
      undefined,
      { outputBytes: 1_048_577, allowDiffMergeDrivers: true }
    );
    if (result.exitCode !== 0 || (result.text && !result.text.endsWith('\0')))
      throw new ProjectError('project_unavailable', '无法完整核对 Git 跟踪文件，执行内容已保留。');
    const paths = [...new Set(result.text.split('\0').filter(Boolean))];
    if (paths.some((relative) => !projectFilePathSchema.safeParse(relative).success))
      throw new ProjectError(
        'project_file_invalid_path',
        'Git 跟踪文件包含不支持的路径，执行内容已保留。'
      );
    return paths;
  }

  /** Recovery never materializes or executes project code before the owner decides. */
  private async withRecovery<T>(
    actor: ProjectActor,
    projectId: string,
    writable: boolean,
    work: (recovery: ProjectWorkspaceRecovery) => Promise<T>,
    busy?: () => T
  ): Promise<T> {
    const check = async () => {
      const project = await readOwnedProject(this.projects, actor, projectId);
      if (!project) throw new ProjectError('project_denied', '项目不存在或不可访问。');
      if (writable && project.lifecycle !== 'active')
        throw new ProjectError('project_archived', '项目已归档，恢复后才能处理执行结果。');
    };
    await check();
    const directory = projectWorkspaceDirectory(this.options.directory, actor.tenantId, projectId);
    const lockKey = `keeco-project-workspace:${actor.tenantId}:${projectId}`;
    const lock = await acquireProjectWorkspaceLock(this.pool, lockKey, { wait: !busy });
    if (!lock) return busy!();
    try {
      await check();
      await assertSafePath(path.resolve(this.options.directory), directory);
      try {
        await cleanupProjectSandboxes(await realpath(directory));
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
      }
      await this.recoverInterruptedWorkspace(directory);
      return await work(this.recovery(directory));
    } finally {
      await lock.release();
    }
  }
  async recoveryReview(actor: ProjectActor, projectId: string) {
    const project = await readOwnedProject(this.projects, actor, projectId);
    if (!project) throw new ProjectError('project_denied', '项目不存在或不可访问。');
    const directory = projectWorkspaceDirectory(this.options.directory, actor.tenantId, projectId);
    await assertSafePath(path.resolve(this.options.directory), directory);
    // Empty-state polling must not queue connections behind a long command.
    if (
      !(await this.recovery(directory).hasPending()) &&
      !(await this.recovery(directory).hasExecution())
    )
      return { available: true, revision: '', entries: [], truncated: false };
    return this.withRecovery(
      actor,
      projectId,
      false,
      (recovery) => recovery.review(),
      () => ({ available: true, pending: true, revision: '', entries: [], truncated: false })
    );
  }
  recoveryFile(
    actor: ProjectActor,
    projectId: string,
    relative: string
  ): Promise<ProjectRecoveryFile> {
    return this.withRecovery(actor, projectId, false, async (recovery) => {
      const { review, entry } = await recovery.selected(relative);
      let text: string | null = null;
      if (entry.kind === 'file' && entry.size <= 1_048_576) {
        const bytes = await recovery.bytes(relative);
        if (isTextContent(bytes)) text = bytes.toString('utf8');
      }
      let current: ProjectRecoveryFile['current'] = null;
      try {
        const value = await this.files.read(actor, projectId, relative);
        current = {
          text: value.formatClass === 'text' ? value.text : null,
          version: value.file.version,
          truncated: value.formatClass === 'text' && value.nextOffset !== null
        };
      } catch (error) {
        if (!(error instanceof ProjectError && error.code === 'project_file_not_found'))
          throw error;
      }
      return {
        revision: review.revision,
        entry,
        current,
        execution: {
          text: text === null ? null : truncateText(text, 20_000),
          truncated: text !== null && text.length > 20_000
        }
      };
    });
  }
  recoveryDownload(actor: ProjectActor, projectId: string, relative: string, revision: string) {
    return this.withRecovery(actor, projectId, false, async (recovery) => {
      await recovery.selected(relative, revision);
      return recovery.bytes(relative, 33_554_432);
    });
  }
  resolveRecovery(actor: ProjectActor, projectId: string, input: ProjectRecoveryResolve) {
    return this.withRecovery(actor, projectId, true, async (recovery) => {
      const { entry } = await recovery.selected(input.path, input.revision);
      if (input.action !== 'keep-project') {
        if (entry.kind !== 'file')
          throw new ProjectError('project_file_invalid_path', '请选择需要保存的执行结果文件。');
        const destination = input.action === 'save-copy' ? input.destination : input.path;
        if (
          !destination ||
          (input.action === 'save-copy' && destination === input.path) ||
          (input.action === 'use-execution' && input.expectedVersion === undefined)
        )
          throw new ProjectError('project_file_invalid_path', '请核对目标路径与当前文件版本。');
        const bytes = await recovery.bytes(input.path);
        await recovery.selected(input.path, input.revision);
        await this.files.store(actor, projectId, {
          path: destination,
          content: bytes,
          expectedVersion: input.action === 'save-copy' ? 0 : input.expectedVersion!
        });
      }
      // File writes use the owner's CAS and never retry. If this cleanup fails,
      // retain the pending item and let the user inspect the saved destination.
      await recovery.discard(input.path, input.revision);
      return recovery.review();
    });
  }

  // -------------------------------------------------------------------------
  // Git operations (work package 4) — one implementation shared by the session
  // tools and the owner API; each runs inside the same locked workspace span.
  // -------------------------------------------------------------------------

  /** Trusted repository adapter span. The workspace lock covers transport and sync-back. */
  async withGit<T>(
    actor: ProjectActor,
    projectId: string,
    work: (source: ProjectGitIndexPort) => Promise<T>,
    signal?: AbortSignal
  ) {
    return this.withWorkspace(
      actor,
      projectId,
      async (session) => this.withGitPort(session, work, signal),
      signal
    );
  }

  /** Runs a hardened gitPort caller in one disposable mount-verified container (900s lifetime). */
  private async withGitPort<T>(
    session: Pick<WorkspaceSession, 'directory' | 'lastCommand'> & { sourceDigest?: string },
    work: (port: ProjectGitIndexPort) => Promise<T>,
    signal?: AbortSignal,
    options?: { outputBytes?: number; allowDiffMergeDrivers?: boolean }
  ): Promise<T> {
    const gitSandbox = createProjectSandboxSession({
      directory: await realpath(session.directory),
      image: this.options.sandboxImage ?? DEFAULT_PROJECT_IMAGE
    });
    const scopedSession: WorkspaceSession = {
      directory: session.directory,
      ...(session.sourceDigest ? { sourceDigest: session.sourceDigest } : {}),
      lastCommand: session.lastCommand,
      runCommand: (argv, runOptions) => {
        const combinedSignal =
          signal && runOptions?.signal
            ? AbortSignal.any([signal, runOptions.signal])
            : (runOptions?.signal ?? signal);
        return this.runCommand(session.directory, argv, {
          timeoutMs: this.timeoutMs,
          outputBytes: options?.outputBytes ?? this.outputBytes,
          ...runOptions,
          sandbox: gitSandbox,
          ...(combinedSignal ? { signal: combinedSignal } : {}),
          onRecord: (fact) => {
            session.lastCommand = fact;
            scopedSession.lastCommand = fact;
          }
        });
      }
    };
    try {
      return await work(
        await this.gitPort(
          scopedSession,
          options?.allowDiffMergeDrivers ? { allowDiffMergeDrivers: true } : undefined
        )
      );
    } finally {
      await gitSandbox.dispose().catch((cause: unknown) => {
        throw new GitSandboxCleanupError(cause);
      });
    }
  }

  private async gitPort(
    session: WorkspaceSession,
    options?: { allowDiffMergeDrivers?: boolean }
  ): Promise<ProjectGitIndexPort> {
    const gitDir = path.join(session.directory, '.git');
    await assertSafePath(session.directory, gitDir);
    const directory = await lstat(gitDir);
    if (!directory.isDirectory())
      throw new ProjectError('project_unavailable', 'Git 元数据目录不可用。');
    const configPath = path.join(gitDir, 'config');
    await assertSafePath(session.directory, configPath);
    if ((await lstat(configPath)).size > 65_536)
      throw new ProjectError('project_unavailable', 'Git 配置文件超出读取限制。');
    const config = await readFile(configPath);
    const validate = async () => {
      await assertSafePath(session.directory, gitDir);
      await assertSafePath(session.directory, configPath);
      if ((await lstat(configPath)).size > 65_536)
        throw new ProjectError('project_unavailable', 'Git 配置文件超出读取限制。');
      const current = await lstat(gitDir);
      if (
        current.dev !== directory.dev ||
        current.ino !== directory.ino ||
        !(await readFile(configPath)).equals(config)
      )
        throw new ProjectError('project_conflict', 'Git 配置或目录已变化，请刷新后重试。');
    };
    const run = async (
      args: string[],
      indexFile?: string,
      author?: { name: string; email: string; preserveAuthor?: boolean }
    ) => {
      await validate();
      // Repository readers prepend Git global options before the subcommand.
      let commandIndex = 0;
      while (args[commandIndex]?.startsWith('-')) {
        commandIndex += ['-c', '-C', '--git-dir', '--work-tree'].includes(args[commandIndex]!)
          ? 2
          : 1;
      }
      const command = args[commandIndex];
      const result = await session.runCommand(
        [
          'git',
          '--literal-pathspecs',
          '--no-optional-locks',
          '--git-dir=/workspace/.git',
          '--work-tree=/workspace',
          ...args
        ],
        {
          timeoutMs: ['switch', 'merge', 'rebase', 'cherry-pick', 'revert'].includes(command!)
            ? 60_000
            : 30_000,
          record: !['status', 'rev-parse', 'ls-files', 'config', 'cat-file', 'check-attr'].includes(
            command!
          ),
          ...(command === 'cat-file' || command === 'diff' ? { outputBytes: 1024 * 1024 + 1 } : {}),
          env: {
            ...GIT_PORT_CONFIG_ENV,
            GIT_CONFIG_NOSYSTEM: '1',
            GIT_EDITOR: 'true',
            GIT_SEQUENCE_EDITOR: 'true',
            GIT_MERGE_AUTOEDIT: 'no',
            GIT_NO_LAZY_FETCH: '1',
            GIT_CONFIG_GLOBAL: '/dev/null',
            GIT_PAGER: 'cat',
            GIT_SSH_COMMAND: 'false',
            GIT_ASKPASS: 'false',
            ...(author
              ? {
                  ...(author.preserveAuthor
                    ? {}
                    : { GIT_AUTHOR_NAME: author.name, GIT_AUTHOR_EMAIL: author.email }),
                  GIT_COMMITTER_NAME: author.name,
                  GIT_COMMITTER_EMAIL: author.email
                }
              : {}),
            ...(indexFile
              ? { GIT_INDEX_FILE: path.posix.join('/workspace/.git', path.basename(indexFile)) }
              : {})
          }
        }
      );
      if (result.stdout.truncated || result.timedOut || result.canceled || result.exitCode === null)
        throw new ProjectError('project_unavailable', 'Git 操作未完成或输出超出限制。');
      await validate();
      return { text: result.stdout.text, exitCode: result.exitCode, stderr: result.stderr.text };
    };
    const configuration = await run(['config', '--local', '--no-includes', '--null', '--list']);
    if (configuration.exitCode !== 0 || hasUnsupportedLocalGitConfig(configuration.text, options))
      throw new ProjectError(
        'project_unavailable',
        '此仓库使用过滤器或外部 Git 配置，当前 Git 面板暂不支持。'
      );
    const commitDefaults = async () => {
      const defaults: Record<string, string> = {};
      for (const scope of ['--system', '--global']) {
        const result = await session.runCommand(
          [
            'git',
            'config',
            scope,
            '--includes',
            '--null',
            '--get-regexp',
            '^(user\\.(name|email)|commit\\.gpgsign|core\\.hookspath)$'
          ],
          { timeoutMs: 30_000, record: false }
        );
        if (result.exitCode === 1) continue;
        if (result.exitCode !== 0 || result.stdout.truncated || result.stdout.totalBytes > 65_536)
          throw new ProjectError('project_unavailable', '无法核验执行环境中的 Git 提交配置。');
        for (const record of result.stdout.text.split('\0').filter(Boolean)) {
          const separator = record.indexOf('\n');
          defaults[record.slice(0, separator)] = record.slice(separator + 1);
        }
      }
      return defaults;
    };
    const publishIndex = async () => {
      await validate();
      // Git observes this mount inside the execution runtime. Publish there too,
      // so a VM filesystem cache cannot retain the replaced index's old size.
      const result = await session.runCommand(
        [
          'node',
          '-e',
          "require('node:fs').renameSync('/workspace/.git/index.lock','/workspace/.git/index')"
        ],
        { timeoutMs: 30_000 }
      );
      if (result.exitCode !== 0 || result.timedOut || result.canceled)
        throw new ProjectError('project_unavailable', 'Git 索引写入未确认，请刷新状态后检查。');
    };
    return {
      root: session.directory,
      gitDir,
      identity: createHash('sha256')
        .update(config)
        .update(String(directory.dev))
        .update(String(directory.ino))
        .digest('hex'),
      commitDefaults,
      validate,
      run,
      publishIndex
    };
  }
  async gitOperationReview(actor: ProjectActor, projectId: string, signal?: AbortSignal) {
    return (
      await this.withWorkspace(
        actor,
        projectId,
        async (session) =>
          this.withGitPort(session, (port) => new ProjectGitOperation(port).review(), signal),
        signal
      )
    ).value;
  }
  async gitOperate(
    actor: ProjectActor,
    projectId: string,
    input: ProjectGitOperationAction,
    signal?: AbortSignal
  ) {
    const result = await this.withWorkspace(
      actor,
      projectId,
      async (session) =>
        this.withGitPort(session, (port) => new ProjectGitOperation(port).act(input), signal),
      signal
    );
    return { ...result.value, sync: result.sync };
  }

  async gitBranches(actor: ProjectActor, projectId: string, signal?: AbortSignal) {
    return (
      await this.withWorkspace(
        actor,
        projectId,
        async (session) =>
          this.withGitPort(session, (port) => new ProjectGitBranches(port).review(), signal),
        signal
      )
    ).value;
  }
  async gitBranchChange(
    actor: ProjectActor,
    projectId: string,
    input: ProjectGitBranchChange,
    signal?: AbortSignal
  ) {
    const result = await this.withWorkspace(
      actor,
      projectId,
      async (session) =>
        this.withGitPort(session, (port) => new ProjectGitBranches(port).change(input), signal),
      signal
    );
    return { ...result.value, sync: result.sync };
  }

  async gitCommitPreview(actor: ProjectActor, projectId: string, signal?: AbortSignal) {
    return (
      await this.withWorkspace(
        actor,
        projectId,
        async (session) =>
          this.withGitPort(session, (port) => new ProjectGitIndex(port).commitReview(), signal),
        signal
      )
    ).value;
  }
  async gitCommitStaged(
    actor: ProjectActor,
    projectId: string,
    input: ProjectGitCommit,
    signal?: AbortSignal
  ) {
    return (
      await this.withWorkspace(
        actor,
        projectId,
        async (session) =>
          this.withGitPort(session, (port) => new ProjectGitIndex(port).commit(input), signal),
        signal
      )
    ).value;
  }
  async gitConflict(actor: ProjectActor, projectId: string, path: string, signal?: AbortSignal) {
    return (
      await this.withWorkspace(
        actor,
        projectId,
        async (session) =>
          this.withGitPort(session, (port) => new ProjectGitIndex(port).conflict(path), signal),
        signal
      )
    ).value;
  }
  async gitResolveConflict(
    actor: ProjectActor,
    projectId: string,
    input: ProjectGitConflictResolve,
    signal?: AbortSignal
  ) {
    const result = await this.withWorkspace(
      actor,
      projectId,
      async (session) =>
        this.withGitPort(
          session,
          (port) => new ProjectGitIndex(port).resolveConflict(input),
          signal
        ),
      signal
    );
    return { ...result.value, sync: result.sync };
  }
  async gitIndexReview(actor: ProjectActor, projectId: string, signal?: AbortSignal) {
    const result = await this.withWorkspace(
      actor,
      projectId,
      async (session) =>
        this.withGitPort(session, (port) => new ProjectGitIndex(port).review(), signal),
      signal
    );
    return result.value;
  }
  async gitIndexUpdate(
    actor: ProjectActor,
    projectId: string,
    input: ProjectGitIndexUpdate,
    signal?: AbortSignal
  ) {
    const result = await this.withWorkspace(
      actor,
      projectId,
      async (session) =>
        this.withGitPort(session, (port) => new ProjectGitIndex(port).update(input), signal),
      signal
    );
    return { ...result.value, sync: result.sync };
  }

  /** Fresh status: materialize → git status → recorded state. */
  async gitStatus(
    actor: ProjectActor,
    projectId: string,
    signal?: AbortSignal
  ): Promise<{
    branch: string | null;
    dirtyFiles: number;
    changes: ProjectGitChange[];
    entries: string[];
    entriesTruncated: boolean;
    exitCode: number | null;
    stderr: OutputSegment;
  }> {
    const { value } = await this.withWorkspace(
      actor,
      projectId,
      async (session) =>
        session.runCommand(
          [
            'git',
            '--no-optional-locks',
            'status',
            '--porcelain=v1',
            '-b',
            '-z',
            '--untracked-files=all'
          ],
          {
            timeoutMs: 30_000,
            record: false
          }
        ),
      signal
    );
    const parsed = parseProjectGitStatus(value.exitCode === 0 ? value.stdout.text : '');
    return {
      branch: parsed.branch,
      dirtyFiles: parsed.changes.length,
      changes: parsed.changes.slice(0, 200),
      entries: parsed.entries.slice(0, 200),
      entriesTruncated: parsed.entries.length > 200 || parsed.incomplete || value.stdout.truncated,
      exitCode: value.exitCode,
      stderr: value.stderr
    };
  }

  async gitDiff(
    actor: ProjectActor,
    projectId: string,
    options: { path?: string; staged?: boolean; signal?: AbortSignal } = {}
  ): Promise<CommandOutcome> {
    const args = [
      'git',
      '--literal-pathspecs',
      '--no-optional-locks',
      'diff',
      '--no-ext-diff',
      '--no-textconv',
      '--ignore-submodules=all'
    ];
    if (options.staged) args.push('--cached');
    args.push('--');
    if (options.path) args.push(options.path);
    const { value } = await this.withWorkspace(
      actor,
      projectId,
      async (session) => session.runCommand(args, { timeoutMs: 60_000, record: false }),
      options.signal
    );
    return value;
  }

  async gitLog(
    actor: ProjectActor,
    projectId: string,
    options: { limit?: number; path?: string; signal?: AbortSignal } = {}
  ): Promise<CommandOutcome> {
    const limit = Math.min(Math.max(options.limit ?? 20, 1), 50);
    const args = [
      'git',
      '--literal-pathspecs',
      '--no-optional-locks',
      'log',
      '--oneline',
      `-n${limit}`
    ];
    if (options.path) args.push('--', options.path);
    const { value } = await this.withWorkspace(
      actor,
      projectId,
      async (session) => session.runCommand(args, { timeoutMs: 30_000, record: false }),
      options.signal
    );
    return value;
  }

  /**
   * Controlled stage/commit: only explicit paths are staged, so the owner's
   * other dirty files stay untouched; before/after dirty counts come back as
   * the change baseline.
   */
  async gitCommit(
    actor: ProjectActor,
    projectId: string,
    input: { message: string; paths: string[] },
    signal?: AbortSignal
  ): Promise<{
    committed: boolean;
    commit: string | null;
    stagedPaths: string[];
    before: { dirtyFiles: number } | null;
    after: { dirtyFiles: number } | null;
    exitCode: number | null;
    output: string;
    stderr: OutputSegment | null;
    sync: Pick<WorkspaceSyncReport, 'changed' | 'created' | 'removed' | 'conflicts' | 'rejected'>;
  }> {
    if (!workspaceGitAvailable())
      throw new Error('git_unavailable: 当前环境没有可用的 git，无法提交。');
    const identity = await this.pool
      .query<{ display_name: string; email: string }>(
        'SELECT display_name,email FROM identity_users WHERE tenant_id=$1 AND id=$2',
        [actor.tenantId, actor.userId]
      )
      .then((result) => result.rows[0])
      .catch(() => undefined);
    const identityEnv: NodeJS.ProcessEnv = {
      GIT_AUTHOR_NAME: identity?.display_name || 'KeeCo 用户',
      GIT_AUTHOR_EMAIL: identity?.email || 'keeco-user@localhost',
      GIT_COMMITTER_NAME: identity?.display_name || 'KeeCo 用户',
      GIT_COMMITTER_EMAIL: identity?.email || 'keeco-user@localhost'
    };
    const { value, sync } = await this.withWorkspace(
      actor,
      projectId,
      async (session) => {
        const statusBefore = await session.runCommand(
          ['git', '--no-optional-locks', 'status', '--porcelain=v1'],
          { timeoutMs: 30_000, record: false }
        );
        if (statusBefore.exitCode !== 0)
          return {
            stage: null,
            commit: null,
            head: null,
            before: null,
            after: null,
            stderr: statusBefore.stderr
          };
        const before = parseGitStatus(statusBefore.stdout.text);
        const stage = await session.runCommand(
          ['git', '--literal-pathspecs', 'add', '--', ...input.paths],
          {
            timeoutMs: 60_000,
            record: false,
            env: identityEnv
          }
        );
        if (stage.exitCode !== 0)
          return { stage, commit: null, head: null, before, after: null, stderr: stage.stderr };
        const commit = await session.runCommand(
          [
            'git',
            '--literal-pathspecs',
            'commit',
            '--only',
            '-q',
            '-m',
            input.message,
            '--',
            ...input.paths
          ],
          {
            timeoutMs: 60_000,
            env: identityEnv
          }
        );
        if (commit.exitCode !== 0)
          return { stage, commit, head: null, before, after: null, stderr: commit.stderr };
        const head = await session.runCommand(['git', 'rev-parse', '--short', 'HEAD'], {
          timeoutMs: 15_000,
          record: false,
          env: identityEnv
        });
        const statusAfter = await session.runCommand(
          ['git', '--no-optional-locks', 'status', '--porcelain=v1'],
          { timeoutMs: 30_000, record: false }
        );
        const after = statusAfter.exitCode === 0 ? parseGitStatus(statusAfter.stdout.text) : null;
        return { stage, commit, head, before, after, stderr: commit.stderr };
      },
      signal
    );
    return {
      committed: value.commit !== null && value.commit.exitCode === 0,
      commit:
        value.head !== null && value.head.exitCode === 0 ? value.head.stdout.text.trim() : null,
      stagedPaths: input.paths,
      before: value.before ? { dirtyFiles: value.before.dirtyFiles } : null,
      after: value.after ? { dirtyFiles: value.after.dirtyFiles } : null,
      exitCode: value.commit ? value.commit.exitCode : null,
      output: value.commit ? value.commit.stdout.text : (value.stderr?.text ?? ''),
      stderr: value.commit ? value.commit.stderr : value.stderr,
      sync: {
        changed: sync.changed,
        created: sync.created,
        removed: sync.removed,
        conflicts: sync.conflicts,
        rejected: sync.rejected
      }
    };
  }

  /** Brings the workspace tree to the database state; DB wins on divergence. */
  private async materialize(
    actor: ProjectActor,
    projectId: string,
    directory: string
  ): Promise<Manifest> {
    await mkdir(directory, { recursive: true });
    const home = path.join(directory, '.keeco', 'home');
    const tmp = path.join(directory, '.keeco', 'tmp');
    await assertSafePath(directory, home);
    await assertSafePath(directory, tmp);
    await mkdir(home, { recursive: true });
    await mkdir(tmp, { recursive: true });
    const manifestPath = manifestPathFor(directory);
    let manifest: Manifest;
    try {
      manifest = Object.assign(
        Object.create(null) as Manifest,
        JSON.parse(await readFile(manifestPath, 'utf8'))
      );
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
      manifest = Object.create(null) as Manifest;
      // Migrate the old in-workspace manifest as a path inventory ONLY. Its
      // versions/digests were command-writable and must never authorize CAS.
      // Keeping the inventory avoids resurrecting old database deletions.
      const legacyPath = path.join(directory, SIDECAR, 'manifest.json');
      await assertSafePath(directory, legacyPath);
      try {
        if ((await lstat(legacyPath)).size > 2_097_152)
          throw new Error('project_manifest_too_large', { cause: error });
        const legacy = JSON.parse(await readFile(legacyPath, 'utf8')) as Record<string, unknown>;
        for (const key of Object.keys(legacy)) {
          if (projectFilePathSchema.safeParse(key).success && !ignoredLegacyPath(key))
            manifest[key] = { version: 0, digest: '' };
        }
      } catch (legacyError) {
        if ((legacyError as NodeJS.ErrnoException).code !== 'ENOENT') throw legacyError;
      }
    }
    const snapshot = await this.files.snapshotForWorkspace(actor, projectId);
    const published: Array<{ path: string; digest: string; size: number }> = [];
    const alive = new Map<string, 'file' | 'directory'>([
      ...snapshot.files.map((row) => [row.path, 'file'] as const),
      ...snapshot.directories.map((row) => [row.path, 'directory'] as const)
    ]);
    // Remove only tracked nodes, children first. A nonempty directory cannot be
    // discarded recursively: it may contain unsynchronized command output.
    for (const tracked of Object.keys(manifest).sort((a, b) => pathDepth(b) - pathDepth(a))) {
      if (reservedWorkspacePath(tracked)) continue;
      const entry = manifest[tracked]!;
      if (alive.get(tracked) === (isDirectoryEntry(entry) ? 'directory' : 'file')) continue;
      const resolved = resolveInside(directory, tracked);
      if (resolved) {
        await assertSafePath(directory, resolved.absolute);
        try {
          if (isDirectoryEntry(entry)) await rmdir(resolved.absolute);
          else await rm(resolved.absolute, { force: true });
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code === 'ENOTEMPTY')
            throw new ProjectError(
              'project_conflict',
              `文件夹 ${tracked} 中仍有未同步内容，请核对后再执行。`
            );
          if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
        }
      }
      delete manifest[tracked];
    }
    for (const row of snapshot.directories.sort((a, b) => pathDepth(a.path) - pathDepth(b.path))) {
      if (reservedWorkspacePath(row.path)) continue;
      const resolved = resolveInside(directory, row.path);
      if (!resolved) continue;
      await assertSafePath(directory, resolved.absolute);
      await mkdir(resolved.absolute, { recursive: true });
      manifest[row.path] = { ...row, kind: 'directory' };
    }
    for (const row of snapshot.files) {
      if (reservedWorkspacePath(row.path)) continue;
      const resolved = resolveInside(directory, row.path);
      if (!resolved) continue;
      const target = resolved.absolute;
      await assertSafePath(directory, target);
      await mkdir(path.dirname(target), { recursive: true });
      const digest = digestBytes(row.content);
      const entry = manifest[row.path];
      const current = isDirectoryEntry(entry) ? undefined : entry;
      let matches = false;
      if (current?.version === row.version && current.digest === digest) {
        try {
          matches = digestBytes(await readFile(target)) === digest;
        } catch {
          matches = false;
        }
      }
      if (!matches) {
        await writeFile(target, row.content);
        published.push({ path: row.path, digest, size: row.content.length });
      }
      manifest[row.path] = { version: row.version, digest };
    }
    if (published.length) await this.verifyMaterializedFiles(directory, tmp, published);
    const bootstrap = await this.ensureGitRepository(actor, projectId, directory);
    if (bootstrap)
      manifest[bootstrap.path] = { version: bootstrap.version, digest: bootstrap.digest };
    await writeFile(manifestPath, JSON.stringify(manifest));
    return manifest;
  }

  /** Opening/streaming inside the VM refreshes shared-mount inode metadata.
   * Git may otherwise see the old size/mtime and silently skip a saved edit.
   * Recreated paths can retain old attributes until the mount cache expires.
   * Verify EOF, digest and refreshed size within the controlled command timeout
   * before allowing any project command; never accept stale metadata. */
  private async verifyMaterializedFiles(
    directory: string,
    temporaryRoot: string,
    files: Array<{ path: string; digest: string; size: number }>
  ): Promise<void> {
    const temporary = await mkdtemp(path.join(temporaryRoot, 'materialized-'));
    try {
      const manifest = path.join(temporary, 'files.json');
      await writeFile(manifest, JSON.stringify(files));
      const result = await this.runCommand(
        directory,
        [
          'node',
          '-e',
          `const fs=require('node:fs'),crypto=require('node:crypto'),path=require('node:path');
        (async()=>{
          const entries=JSON.parse(fs.readFileSync(process.argv[1],'utf8'));
          for(const entry of entries){
            const file=path.join('/workspace',entry.path);
            let verified=false;
            for(let attempt=0;attempt<30&&!verified;attempt++){
              const hash=crypto.createHash('sha256');let size=0;
              for await(const chunk of fs.createReadStream(file)){hash.update(chunk);size+=chunk.length;}
              const digest=hash.digest('hex'),statSize=fs.statSync(file).size;
              verified=size===entry.size&&digest===entry.digest&&statSize===size;
              if(!verified)await new Promise(resolve=>setTimeout(resolve,100));
            }
            if(!verified)throw new Error('project_workspace_mount_content_mismatch');
          }
        })().catch(error=>{console.error(error.message);process.exitCode=1;});`,
          path.posix.join(
            '/workspace',
            path.relative(directory, manifest).split(path.sep).join('/')
          )
        ],
        { timeoutMs: 30_000, outputBytes: 4_096, record: false }
      );
      if (result.exitCode !== 0) {
        throw new ProjectSandboxError(new Error(result.stderr.text));
      }
    } finally {
      await rm(temporary, { recursive: true, force: true });
    }
  }

  /**
   * Initializes the workspace repo (history lives in the directory, not the
   * DB). The default .gitignore is infrastructure, not a command product: it
   * is stored as a real project file here so the first sync-back reports it
   * as unchanged instead of attributing it to the first command.
   */
  private async ensureGitRepository(
    actor: ProjectActor,
    projectId: string,
    directory: string
  ): Promise<{ path: string; version: number; digest: string } | null> {
    if (!workspaceGitAvailable()) return null;
    try {
      await stat(path.join(directory, '.git'));
      return null;
    } catch {
      /* not initialized yet */
    }
    const identityEnv: NodeJS.ProcessEnv = {
      GIT_AUTHOR_NAME: 'KeeCo Workspace',
      GIT_AUTHOR_EMAIL: 'keeco-workspace@localhost',
      GIT_COMMITTER_NAME: 'KeeCo Workspace',
      GIT_COMMITTER_EMAIL: 'keeco-workspace@localhost',
      GIT_CONFIG_NOSYSTEM: '1',
      GIT_CONFIG_GLOBAL: '/dev/null'
    };
    const safeGitPrefix = [
      'git',
      '-c',
      'core.hooksPath=/dev/null',
      '-c',
      'core.fsmonitor=false',
      '-c',
      'gc.auto=0',
      '-c',
      'maintenance.auto=false',
      '-c',
      'commit.gpgSign=false'
    ];
    try {
      const gitignore = path.join(directory, '.gitignore');
      await assertSafePath(directory, gitignore);
      let created: { path: string; version: number; digest: string } | null = null;
      try {
        await stat(gitignore);
      } catch {
        const content = `${[SIDECAR, ...WORKSPACE_IGNORED_ENTRIES].map((entry) => `${entry}/`).join('\n')}\n`;
        const bytes = Buffer.from(content, 'utf8');
        await writeFile(gitignore, bytes);
        const view = await this.files.store(actor, projectId, {
          path: '.gitignore',
          content: bytes,
          expectedVersion: 0
        });
        created = { path: '.gitignore', version: view.version, digest: digestBytes(bytes) };
      }
      let init = await this.runCommand(directory, [...safeGitPrefix, 'init', '-q', '-b', 'main'], {
        timeoutMs: 30_000,
        outputBytes: 8_192,
        record: false,
        env: identityEnv
      });
      if (init.exitCode !== 0)
        init = await this.runCommand(directory, [...safeGitPrefix, 'init', '-q'], {
          timeoutMs: 30_000,
          outputBytes: 8_192,
          record: false,
          env: identityEnv
        });
      if (init.exitCode !== 0) return created;
      await this.runCommand(directory, [...safeGitPrefix, 'add', '-A'], {
        timeoutMs: 60_000,
        outputBytes: 8_192,
        record: false,
        env: identityEnv
      });
      await this.runCommand(
        directory,
        [...safeGitPrefix, 'commit', '-q', '-m', 'KeeCo workspace baseline'],
        {
          timeoutMs: 60_000,
          outputBytes: 8_192,
          record: false,
          env: identityEnv
        }
      );
      return created;
    } catch {
      /* repository bootstrap is best-effort; tools report git honestly when absent */
      return null;
    }
  }

  /**
   * Writes process-side changes back through the per-path CAS. Files the
   * database moved while the command ran (another tool call) are reported as
   * conflicts; oversized and invalid paths are skipped honestly.
   */
  private async syncback(
    actor: ProjectActor,
    projectId: string,
    directory: string,
    manifest: Manifest
  ): Promise<WorkspaceSyncReport> {
    const report: WorkspaceSyncReport = {
      changed: [],
      created: [],
      removed: [],
      createdDirectories: [],
      removedDirectories: [],
      conflicts: [],
      skippedOversized: [],
      skippedInvalid: [],
      rejected: [],
      ignoredNew: 0,
      scanTruncated: false
    };
    const root = await realpath(directory);
    const diskFiles: string[] = [];
    const diskDirectories: string[] = [];
    const ignoredPath = workspacePathFilter([
      ...Object.keys(manifest),
      ...(await this.trackedWorkspacePaths(directory))
    ]);
    await this.walk(root, '', diskFiles, diskDirectories, report, ignoredPath);
    const dbVersions = await this.files.aliveVersions(actor, projectId);
    const onDisk = new Set(diskFiles);
    const blocked = new Set<string>();
    const isBlocked = (relative: string) =>
      [...blocked].some((parent) => relative === parent || relative.startsWith(`${parent}/`));
    const directoryError = (relative: string, error: unknown) => {
      blocked.add(relative);
      if (
        error instanceof ProjectError &&
        ['project_file_version_conflict', 'project_file_exists'].includes(error.code)
      )
        report.conflicts.push({
          path: relative,
          reason: error.code === 'project_file_exists' ? 'unknown_base' : 'database_moved'
        });
      else
        report.rejected.push({
          path: relative,
          reason: error instanceof Error ? error.message : String(error)
        });
    };
    for (const relative of diskDirectories.sort((a, b) => pathDepth(a) - pathDepth(b))) {
      if (isBlocked(relative)) continue;
      const base = manifest[relative];
      if (base && !isDirectoryEntry(base)) {
        directoryError(
          relative,
          new ProjectError('project_file_exists', '文件已被替换为文件夹，请先核对。')
        );
        continue;
      }
      try {
        await assertSafePath(directory, path.join(directory, relative));
        if (!(await lstat(path.join(directory, relative))).isDirectory())
          throw new Error('project_workspace_unsafe_path');
        const current = await this.files.syncWorkspaceDirectory(actor, projectId, {
          path: relative,
          expected: base ?? null,
          parents: parentsFor(manifest, relative)
        });
        if (current) manifest[relative] = { ...current, kind: 'directory' };
        if (!base) report.createdDirectories.push(relative);
      } catch (error) {
        directoryError(relative, error);
      }
    }
    for (const relative of diskFiles) {
      if (isBlocked(relative)) continue;
      const resolved = resolveInside(directory, relative);
      if (!resolved) {
        report.skippedInvalid.push(relative);
        continue;
      }
      let content: Buffer;
      try {
        await assertSafePath(directory, resolved.absolute);
        if ((await lstat(resolved.absolute)).size > 1_048_576) {
          report.skippedOversized.push(relative);
          continue;
        }
        content = await readFile(resolved.absolute);
      } catch {
        report.skippedInvalid.push(relative);
        continue;
      }
      const digest = digestBytes(content);
      const base = manifest[relative];
      if (isDirectoryEntry(base)) {
        directoryError(
          relative,
          new ProjectError('project_file_exists', '文件夹已被替换为文件，请先核对。')
        );
        continue;
      }
      if (base?.digest === digest) {
        // Unchanged since materialization; adopt any newer database version so
        // the next materialization keeps the database as the authority.
        const dbVersion = dbVersions.get(relative);
        if (dbVersion !== undefined && dbVersion !== base.version)
          manifest[relative] = { version: dbVersion, digest };
        continue;
      }
      if (content.length > 1_048_576) {
        report.skippedOversized.push(relative);
        continue;
      }
      const dbVersion = dbVersions.get(relative);
      try {
        if (dbVersion === undefined && base !== undefined) {
          report.conflicts.push({ path: relative, reason: 'database_moved' });
        } else if (dbVersion === undefined) {
          const view = await this.files.store(actor, projectId, {
            path: relative,
            content,
            workspaceParents: parentsFor(manifest, relative),
            expectedVersion: 0
          });
          manifest[relative] = { version: view.version, digest };
          report.created.push(relative);
        } else if (base === undefined) {
          report.conflicts.push({
            path: relative,
            reason: 'unknown_base',
            databaseVersion: dbVersion
          });
        } else if (base.version !== dbVersion) {
          report.conflicts.push({
            path: relative,
            reason: 'database_moved',
            databaseVersion: dbVersion
          });
        } else {
          const view = await this.files.store(actor, projectId, {
            path: relative,
            content,
            workspaceParents: parentsFor(manifest, relative),
            expectedVersion: dbVersion
          });
          manifest[relative] = { version: view.version, digest };
          report.changed.push(relative);
        }
      } catch (error) {
        if (
          error instanceof ProjectError &&
          ['project_file_exists', 'project_file_version_conflict'].includes(error.code)
        ) {
          report.conflicts.push({
            path: relative,
            reason: error.code === 'project_file_exists' ? 'unknown_base' : 'database_moved',
            ...(dbVersion !== undefined ? { databaseVersion: dbVersion } : {})
          });
          continue;
        }
        // Quota and other honest rejections are reported, not swallowed.
        report.rejected.push({
          path: relative,
          reason: error instanceof ProjectError ? `${error.code}: ${error.message}` : String(error)
        });
      }
    }
    for (const relative of Object.keys(manifest)) {
      const base = manifest[relative]!;
      if (isDirectoryEntry(base) || isBlocked(relative)) continue;
      if (report.scanTruncated || onDisk.has(relative) || ignoredPath(relative)) continue;
      // A skipped link/directory/special entry is not a deletion. Confirm absence.
      try {
        await assertSafePath(directory, path.join(directory, relative));
        await lstat(path.join(directory, relative));
        report.skippedInvalid.push(relative);
        continue;
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'ENOENT') {
          report.skippedInvalid.push(relative);
          continue;
        }
      }
      const dbVersion = dbVersions.get(relative);
      if (dbVersion === undefined) {
        delete manifest[relative];
        continue;
      }
      if (base.version !== dbVersion) {
        report.conflicts.push({
          path: relative,
          reason: 'database_moved',
          databaseVersion: dbVersion
        });
        continue;
      }
      try {
        await this.files.remove(actor, projectId, {
          path: relative,
          workspaceParents: parentsFor(manifest, relative),
          expectedVersion: base.version
        });
        report.removed.push(relative);
        delete manifest[relative];
      } catch (error) {
        report.rejected.push({
          path: relative,
          reason: error instanceof ProjectError ? `${error.code}: ${error.message}` : String(error)
        });
      }
    }
    // Delete only empty directories whose original identity still exists. File
    // conflicts or concurrent additions keep their parent directories intact.
    if (!report.scanTruncated) {
      const directoriesOnDisk = new Set(diskDirectories);
      for (const relative of Object.keys(manifest).sort((a, b) => pathDepth(b) - pathDepth(a))) {
        const base = manifest[relative]!;
        if (
          !isDirectoryEntry(base) ||
          directoriesOnDisk.has(relative) ||
          isBlocked(relative) ||
          ignoredPath(relative)
        )
          continue;
        try {
          await assertSafePath(directory, path.join(directory, relative));
          await lstat(path.join(directory, relative));
          report.skippedInvalid.push(relative);
          continue;
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code !== 'ENOENT') {
            report.skippedInvalid.push(relative);
            continue;
          }
        }
        try {
          await this.files.syncWorkspaceDirectory(actor, projectId, {
            path: relative,
            expected: base,
            parents: parentsFor(manifest, relative),
            remove: true
          });
          delete manifest[relative];
          report.removedDirectories.push(relative);
        } catch (error) {
          directoryError(relative, error);
        }
      }
    }
    await this.recovery(directory).capture([
      ...report.conflicts.map((entry) => ({
        path: entry.path,
        reason: '项目内容在执行期间发生变化'
      })),
      ...report.rejected.map((entry) => ({ path: entry.path, reason: entry.reason })),
      ...report.skippedOversized.map((path) => ({ path, reason: '超过项目单文件上限' })),
      ...report.skippedInvalid.map((path) => ({ path, reason: '无法作为普通项目文件同步' }))
    ]);
    await writeFile(manifestPathFor(directory), JSON.stringify(manifest));
    return report;
  }

  private async walk(
    root: string,
    relative: string,
    files: string[],
    directories: string[],
    report: WorkspaceSyncReport,
    ignoredPath: (relative: string) => boolean
  ): Promise<void> {
    if (files.length + directories.length >= WALK_ENTRY_CAP) {
      report.scanTruncated = true;
      return;
    }
    const entries = await readdir(path.join(root, relative), { withFileTypes: true });
    for (const entry of entries) {
      if (files.length + directories.length >= WALK_ENTRY_CAP) {
        report.scanTruncated = true;
        return;
      }
      const childRelative = relative ? `${relative}/${entry.name}` : entry.name;
      if (ignoredPath(childRelative)) {
        report.ignoredNew += 1;
        continue;
      }
      if (entry.isDirectory()) {
        directories.push(childRelative);
        await this.walk(root, childRelative, files, directories, report, ignoredPath);
      } else if (entry.isFile()) files.push(childRelative);
      // Symlinks and other node types are skipped — never followed into.
    }
  }

  /** Refreshes project_workspace_state from git status, if git is usable. */
  private async refreshState(
    actor: ProjectActor,
    projectId: string,
    lastCommand: CommandFact | null
  ): Promise<void> {
    let branch: string | null = null;
    let dirtyFiles = 0;
    if (workspaceGitAvailable()) {
      const directory = projectWorkspaceDirectory(
        this.options.directory,
        actor.tenantId,
        projectId
      );
      const status = await this.runCommand(
        directory,
        [
          'git',
          '--no-optional-locks',
          '-c',
          'core.hooksPath=/dev/null',
          '-c',
          'core.fsmonitor=false',
          '-c',
          'gc.auto=0',
          '-c',
          'maintenance.auto=false',
          '-c',
          'commit.gpgSign=false',
          'status',
          '--porcelain=v1',
          '-b'
        ],
        {
          timeoutMs: 30_000,
          outputBytes: 65_536,
          record: false,
          env: {
            GIT_CONFIG_NOSYSTEM: '1',
            GIT_CONFIG_GLOBAL: '/dev/null'
          }
        }
      );
      const parsed = parseGitStatus(status.exitCode === 0 ? status.stdout.text : '');
      branch = parsed.branch;
      dirtyFiles = parsed.dirtyFiles;
    }
    await recordProjectWorkspaceState(this.projects.engine, actor, projectId, {
      branch,
      dirtyFiles,
      lastCommand
    });
  }

  /** The controlled spawner: argv-only, whitelisted env, process-group kill, bounded output. */
  private async runCommand(
    directory: string,
    argv: string[],
    options: RunCommandOptions & {
      outputBytes: number;
      timeoutMs: number;
      onRecord?: (fact: CommandFact) => void;
      sandbox?: ProjectSandboxSession;
    }
  ): Promise<CommandOutcome> {
    const validated = validateCommandArgv(argv);
    if (!validated.ok)
      return {
        argv: [],
        exitCode: null,
        signal: null,
        timedOut: false,
        canceled: false,
        durationMs: 0,
        stdout: emptySegment(),
        stderr: { text: validated.reason, totalBytes: 0, truncated: false }
      };
    let cwd = directory;
    if (options.cwd) {
      const resolved = resolveInside(directory, options.cwd);
      if (!resolved)
        return {
          argv: validated.argv,
          exitCode: null,
          signal: null,
          timedOut: false,
          canceled: false,
          durationMs: 0,
          stdout: emptySegment(),
          stderr: {
            text: '无效的工作目录：必须是工作区内的相对目录。',
            totalBytes: 0,
            truncated: false
          }
        };
      cwd = resolved.absolute;
    }
    await assertSafePath(directory, cwd);
    options.signal?.throwIfAborted();
    const env = { ...buildCommandEnv('/workspace/.keeco/home', '/tmp'), ...options.env };
    const timeout = Math.min(Math.max(options.timeoutMs, 1_000), 600_000);
    const containerCwd = path.posix.join(
      '/workspace',
      path.relative(directory, cwd).split(path.sep).join('/')
    );
    const execution = options.sandbox
      ? await options.sandbox.prepare({
          cwd: containerCwd,
          argv: validated.argv,
          env,
          timeoutMs: timeout,
          ...(options.signal ? { signal: options.signal } : {})
        })
      : await (async () => {
          const oneShot = await createProjectSandbox({
            directory: await realpath(directory),
            cwd: containerCwd,
            argv: validated.argv,
            env,
            image: this.options.sandboxImage ?? DEFAULT_PROJECT_IMAGE,
            timeoutMs: timeout
          });
          return { argv: oneShot.argv, abort: () => oneShot.dispose(), finalize: true };
        })();
    if (options.signal?.aborted) {
      await execution.abort();
      options.signal.throwIfAborted();
    }
    const started = Date.now();
    const stdout = new OutputCollector(options.outputBytes, Math.floor(options.outputBytes / 4));
    const stderr = new OutputCollector(options.outputBytes, Math.floor(options.outputBytes / 4));
    let abortError: unknown;
    let abortPromise: Promise<void> | undefined;
    const outcome = await new Promise<CommandOutcome>((resolveRun) => {
      const child = spawn(execution.argv[0]!, execution.argv.slice(1), {
        detached: process.platform !== 'win32',
        stdio: ['ignore', 'pipe', 'pipe']
      });
      let timedOut = false;
      let canceled = false;
      let settled = false;
      const killWithEscalation = () => {
        abortPromise ??= execution
          .abort()
          .catch((error) => {
            abortError = error;
          })
          .finally(() => {
            if (typeof child.pid === 'number') killTree(child.pid, 'SIGKILL');
          });
      };
      // Started before the listeners below so a synchronous abort path can
      // never observe an uninitialized timer; cleared only via finish().
      const timer: NodeJS.Timeout = setTimeout(() => {
        timedOut = true;
        killWithEscalation();
      }, timeout);
      const finish = (
        exitCode: number | null,
        signalName: string | null,
        stderrOverride?: OutputSegment
      ) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        if (options.signal && onAbort) options.signal.removeEventListener('abort', onAbort);
        resolveRun({
          argv: validated.argv,
          exitCode: timedOut || canceled ? null : exitCode,
          signal: signalName,
          timedOut,
          canceled,
          durationMs: Date.now() - started,
          stdout: stdout.finish(),
          stderr: stderrOverride ?? stderr.finish()
        });
      };
      const onAbort = () => {
        canceled = true;
        killWithEscalation();
      };
      if (options.signal) {
        if (options.signal.aborted) onAbort();
        else options.signal.addEventListener('abort', onAbort, { once: true });
      }
      child.stdout?.on('data', (chunk: Buffer) => stdout.push(chunk));
      child.stderr?.on('data', (chunk: Buffer) => stderr.push(chunk));
      child.on('error', (error) =>
        finish(null, null, {
          text: `无法启动命令：${String(error)}`,
          totalBytes: 0,
          truncated: false
        })
      );
      child.on('close', (exitCode, signalName) => finish(exitCode, signalName));
    }).finally(() => ('finalize' in execution ? execution.abort() : Promise.resolve()));
    if (abortPromise) await abortPromise;
    if (abortError) throw abortError;
    if (options.record !== false && options.onRecord)
      options.onRecord({ command: validated.argv.join(' '), exitCode: outcome.exitCode });
    return outcome;
  }
}

/** Parses `git status --porcelain=v1 -b` into bounded facts. */
export function parseGitStatus(output: string): {
  branch: string | null;
  dirtyFiles: number;
  entries: string[];
} {
  const lines = output.split('\n').filter((line) => line.length > 0);
  let branch: string | null = null;
  const entries: string[] = [];
  for (const line of lines) {
    if (line.startsWith('## ')) {
      const head = line.slice(3).split('...')[0]!.trim();
      branch = head.startsWith('HEAD (no branch)')
        ? null
        : head.replace('HEAD detached at ', 'detached:');
    } else entries.push(line);
  }
  return { branch, dirtyFiles: entries.length, entries };
}
