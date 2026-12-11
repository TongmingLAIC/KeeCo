import { execFile } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { constants, lstatSync, watch as watchNative, type Stats } from 'node:fs';
import { lstat, mkdtemp, open, realpath, rm, writeFile } from 'node:fs/promises';
import { homedir, tmpdir } from 'node:os';
import { basename, dirname, isAbsolute, join, relative, sep } from 'node:path';
import { promisify } from 'node:util';
import { watch } from 'chokidar';
import { ProjectError, type ProjectActor } from '../sessions/index.js';
import type { LocalProjectFolders } from '../projects/local-folders.js';
import { localGitMetadata } from '../projects/local-git-metadata.js';

const execFileAsync = promisify(execFile);

const GIT_SAFE_ARGS = [
  '--literal-pathspecs',
  '--no-optional-locks',
  '-c',
  'core.fsmonitor=false',
  '-c',
  'submodule.recurse=false',
  '-c',
  'gc.auto=0',
  '-c',
  'maintenance.auto=false',
  '-c',
  'core.untrackedCache=false',
  '-c',
  `core.hooksPath=${process.platform === 'win32' ? 'NUL' : '/dev/null'}`
] as const;

const gitSafeEnv = (): NodeJS.ProcessEnv => ({
  PATH: process.env.PATH,
  SystemRoot: process.env.SystemRoot,
  HOME: homedir(),
  GIT_CONFIG_NOSYSTEM: '1',
  GIT_CONFIG_GLOBAL: process.platform === 'win32' ? 'NUL' : '/dev/null',
  GIT_TERMINAL_PROMPT: '0'
});

type Observation = {
  root: string;
  close?: () => void | Promise<void>;
  epoch: string;
  revision: number;
  touched: number;
  rootMtimeMs: number;
  retryAt?: number;
  state: 'starting' | 'watching' | 'unavailable';
  trackedFiles?: Set<string>;
  trackedDirs?: Set<string>;
  trackedIndexPath?: string | null;
  refreshingTracked?: boolean;
  pendingTrackedRefresh?: boolean;
  queuedTrackedOnSync?:
    | ((delta: { removed: string[]; watchTargets: Set<string>; indexPath: string | null }) => void)
    | undefined;
};
const ignoredDirectories = new Set([
  'node_modules',
  'dist',
  'target',
  '__pycache__',
  '.local',
  '.next',
  '.nuxt',
  '.cache',
  '.keeco',
  '.turbo',
  '.parcel-cache',
  '.pytest_cache',
  '.mypy_cache',
  '.ruff_cache',
  '.tox',
  '.venv',
  '.gradle',
  '.terraform',
  '.expo',
  '.dart_tool',
  '.metals',
  '.serverless'
]);
const ignoredPath = (
  name: string,
  stats?: { isDirectory(): boolean; isSymbolicLink?(): boolean },
  trackedFiles?: ReadonlySet<string>,
  trackedDirs?: ReadonlySet<string>
) => {
  const parts = name.split(sep);
  if (parts.length > 33) return true;
  const normalized = sep === '/' ? name : name.split(sep).join('/');
  const inIgnoredDir = parts.some(
    (part, index) =>
      ignoredDirectories.has(part) && (index < parts.length - 1 || stats?.isDirectory())
  );
  if (inIgnoredDir) {
    if (!trackedFiles?.has(normalized) && !trackedDirs?.has(normalized)) return true;
    if (stats?.isSymbolicLink?.()) return true;
    // Chokidar invokes ignored(path) without stats prior to stat(); keep tracked dirs eligible.
    if (!stats) return false;
    if (stats.isDirectory()) return !trackedDirs?.has(normalized);
    return !trackedFiles?.has(normalized);
  }
  return (
    parts[0] === '.git' && (['objects', 'logs'].includes(parts[1] ?? '') || name.endsWith('.lock'))
  );
};

type TrackedSnapshot = {
  files: Set<string>;
  dirs: Set<string>;
  watchTargets: Set<string>;
  indexPath: string | null;
};

type GitMetadataResolver = (root: string) => Promise<{ gitDir: string } | null>;

const isExternalIndex = (root: string, indexPath: string) => {
  const relIndex = relative(root, indexPath);
  return relIndex.startsWith('..') || isAbsolute(relIndex);
};

async function fallbackValidateGitRoot(selected: string) {
  const path = await realpath(selected);
  const info = await lstat(path);
  if (!info.isDirectory() || info.isSymbolicLink()) {
    throw new ProjectError('project_unavailable', 'Git 元数据不可用或工作树关联已变化。');
  }
  return { path, device: String(info.dev), inode: String(info.ino) };
}

async function inspectTrackedPath(
  root: string,
  realRoot: string,
  relUnixPath: string,
  dirStateCache: Map<string, 'dir' | 'missing' | 'unsafe'>
): Promise<{ allowed: false } | { allowed: true; watchTarget: string | null }> {
  const parts = relUnixPath.split('/').filter(Boolean);
  if (!parts.length || parts.some((part) => part === '.' || part === '..')) {
    return { allowed: false };
  }
  let current = root;
  let nearestExistingParent = root;
  let ancestorMissing = false;
  for (let i = 0; i < parts.length - 1; i++) {
    current = join(current, parts[i]!);
    let state = dirStateCache.get(current);
    if (state === undefined) {
      try {
        const info = await lstat(current);
        state = info.isDirectory() && !info.isSymbolicLink() ? 'dir' : 'unsafe';
      } catch (error) {
        state = (error as NodeJS.ErrnoException).code === 'ENOENT' ? 'missing' : 'unsafe';
      }
      dirStateCache.set(current, state);
    }
    if (state === 'unsafe') return { allowed: false };
    if (state === 'missing') {
      ancestorMissing = true;
      break;
    }
    nearestExistingParent = current;
  }
  if (ancestorMissing) {
    return {
      allowed: true,
      watchTarget: nearestExistingParent === root ? null : nearestExistingParent
    };
  }
  const fullPath = join(root, ...parts);
  try {
    const info = await lstat(fullPath);
    if (info.isSymbolicLink() || !info.isFile()) return { allowed: false };
    const resolved = await realpath(fullPath).catch(() => null);
    if (!resolved || !resolved.startsWith(realRoot + sep)) return { allowed: false };
    return { allowed: true, watchTarget: fullPath };
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
      return {
        allowed: true,
        watchTarget: nearestExistingParent === root ? null : nearestExistingParent
      };
    }
    return { allowed: false };
  }
}

async function readTrackedInIgnoredDirs(
  root: string,
  resolveGitMetadata: GitMetadataResolver
): Promise<TrackedSnapshot> {
  const empty: TrackedSnapshot = {
    files: new Set(),
    dirs: new Set(),
    watchTargets: new Set(),
    indexPath: null
  };
  let tempDir: string | undefined;
  try {
    const metadata = await resolveGitMetadata(root);
    if (!metadata) return empty;
    const candidateIndex = join(metadata.gitDir, 'index');
    let indexHandle;
    try {
      indexHandle = await open(candidateIndex, constants.O_RDONLY | constants.O_NOFOLLOW);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
        return { ...empty, indexPath: candidateIndex };
      }
      return empty;
    }
    let indexBytes: Buffer;
    try {
      const indexStat = await indexHandle.stat();
      if (!indexStat.isFile() || indexStat.size > 64 * 1024 * 1024) return empty;
      indexBytes = await indexHandle.readFile();
    } finally {
      await indexHandle.close().catch(() => {});
    }
    tempDir = await mkdtemp(join(tmpdir(), 'keeco-git-idx-'));
    const tempIndex = join(tempDir, 'index');
    await writeFile(tempIndex, indexBytes, { mode: 0o600 });
    const execOptions = {
      timeout: 3000,
      maxBuffer: 8 * 1024 * 1024,
      env: { ...gitSafeEnv(), GIT_INDEX_FILE: tempIndex },
      windowsHide: true
    };
    const [{ stdout }, realRoot] = await Promise.all([
      execFileAsync(
        'git',
        [
          '-C',
          root,
          '--git-dir',
          metadata.gitDir,
          '--work-tree',
          root,
          ...GIT_SAFE_ARGS,
          'ls-files',
          '-z'
        ],
        execOptions
      ),
      realpath(root)
    ]);
    const indexPath = candidateIndex;
    const files = new Set<string>();
    const dirs = new Set<string>();
    const watchTargets = new Set<string>();
    const dirStateCache = new Map<string, 'dir' | 'missing' | 'unsafe'>();
    for (const raw of stdout.split('\0')) {
      if (!raw) continue;
      const parts = raw.split('/');
      if (!parts.slice(0, -1).some((part) => ignoredDirectories.has(part))) continue;
      const inspected = await inspectTrackedPath(root, realRoot, raw, dirStateCache);
      if (!inspected.allowed) continue;
      files.add(raw);
      if (inspected.watchTarget) watchTargets.add(inspected.watchTarget);
      let current = dirname(raw);
      while (current && current !== '.') {
        dirs.add(current);
        current = dirname(current);
      }
    }
    return { files, dirs, watchTargets, indexPath };
  } catch {
    return empty;
  } finally {
    if (tempDir) await rm(tempDir, { recursive: true, force: true }).catch(() => {});
  }
}

/** Ephemeral invalidation hints, never file versions, resource IDs or authorization evidence. */
export class LocalProjectChanges {
  // Watched entries per project: pathological trees must fall back to the same
  // authorized-read path as a full watcher pool, not grow kernel watch state.
  static readonly entryLimit = 100_000;
  private readonly observations = new Map<string, Observation>();
  private readonly closing = new Set<Promise<void>>();
  private active = true;
  private readonly sweep: ReturnType<typeof setInterval>;
  constructor(
    private readonly folders: Pick<LocalProjectFolders, 'access'> &
      Partial<Pick<LocalProjectFolders, 'gitMetadata'>>,
    private readonly limits: { entries?: number } = {}
  ) {
    this.sweep = setInterval(() => {
      const horizon = Date.now() - 60_000;
      for (const [key, entry] of this.observations)
        if (entry.touched < horizon) this.retire(key, entry);
    }, 15_000);
    this.sweep.unref();
  }
  private resolveGitMetadata(root: string) {
    return this.folders.gitMetadata
      ? this.folders.gitMetadata(root, true)
      : localGitMetadata(root, fallbackValidateGitRoot, true);
  }
  private retire(key: string, entry: Observation) {
    if (this.observations.get(key) === entry) this.observations.delete(key);
    this.closeWatcher(entry);
  }
  private closeWatcher(entry: Observation) {
    const close = entry.close;
    if (!close) return;
    delete entry.close;
    const closing = Promise.resolve(close()).finally(() => this.closing.delete(closing));
    this.closing.add(closing);
    void closing.catch(() => {});
  }
  private refreshTrackedIgnored(
    key: string,
    entry: Observation,
    onSync?: (delta: {
      removed: string[];
      watchTargets: Set<string>;
      indexPath: string | null;
    }) => void
  ) {
    if (entry.refreshingTracked) {
      entry.pendingTrackedRefresh = true;
      if (onSync) entry.queuedTrackedOnSync = onSync;
      return;
    }
    entry.refreshingTracked = true;
    entry.pendingTrackedRefresh = false;
    void readTrackedInIgnoredDirs(entry.root, (root) => this.resolveGitMetadata(root))
      .then((snapshot) => {
        if (!this.active || this.observations.get(key) !== entry) return;
        const prevFiles = entry.trackedFiles;
        entry.trackedFiles = snapshot.files;
        entry.trackedDirs = snapshot.dirs;
        entry.trackedIndexPath = snapshot.indexPath;
        const added = prevFiles
          ? [...snapshot.files].filter((file) => !prevFiles.has(file))
          : [...snapshot.files];
        const removed = prevFiles ? [...prevFiles].filter((file) => !snapshot.files.has(file)) : [];
        if (onSync) {
          onSync({
            removed,
            watchTargets: snapshot.watchTargets,
            indexPath: snapshot.indexPath
          });
        }
        if (
          (prevFiles !== undefined && (added.length > 0 || removed.length > 0)) ||
          (prevFiles === undefined && snapshot.files.size > 0)
        ) {
          entry.revision += 1;
        }
      })
      .catch(() => {})
      .finally(() => {
        entry.refreshingTracked = false;
        if (entry.pendingTrackedRefresh && this.active && this.observations.get(key) === entry) {
          const nextSync = entry.queuedTrackedOnSync ?? onSync;
          entry.pendingTrackedRefresh = false;
          entry.queuedTrackedOnSync = undefined;
          this.refreshTrackedIgnored(key, entry, nextSync);
        }
      });
  }
  private startWatcher(key: string, entry: Observation) {
    const { root } = entry;
    const unavailable = () => {
      if (entry.state === 'unavailable') return;
      entry.state = 'unavailable';
      entry.retryAt = Date.now() + 60_000;
      this.closeWatcher(entry);
    };
    const isGitIndexEvent = (nameOrRel: string, fullPath?: string) => {
      if (nameOrRel === '.git' || nameOrRel === '.git/index' || nameOrRel === `.git${sep}index`) {
        return true;
      }
      return !!entry.trackedIndexPath && fullPath === entry.trackedIndexPath;
    };
    // macOS supplies recursive FSEvents for a directory with one watcher.
    if (process.platform === 'darwin' && this.limits.entries === undefined) {
      try {
        let closed = false;
        let externalIndexWatcher: ReturnType<typeof watchNative> | undefined;
        let watchedExternalIndexPath: string | null = null;
        const watchStats = (name: string) => {
          let info: ReturnType<typeof lstatSync> | null | undefined;
          const stat = () => {
            if (info !== undefined) return info;
            try {
              info = lstatSync(join(root, name));
            } catch {
              info = null;
            }
            return info;
          };
          return {
            isDirectory: () => stat()?.isDirectory() ?? false,
            isSymbolicLink: () => stat()?.isSymbolicLink() ?? false
          };
        };
        const clearExternalIndexWatcher = () => {
          const external = externalIndexWatcher;
          externalIndexWatcher = undefined;
          watchedExternalIndexPath = null;
          external?.close();
        };
        const syncNativeTracked = () =>
          this.refreshTrackedIgnored(key, entry, ({ indexPath }) => {
            if (
              closed ||
              entry.state === 'unavailable' ||
              !this.active ||
              this.observations.get(key) !== entry
            ) {
              return;
            }
            if (!indexPath || !isExternalIndex(root, indexPath)) {
              clearExternalIndexWatcher();
              return;
            }
            if (watchedExternalIndexPath === indexPath) return;
            clearExternalIndexWatcher();
            watchedExternalIndexPath = indexPath;
            const indexName = basename(indexPath);
            try {
              const nextWatcher = watchNative(
                dirname(indexPath),
                { persistent: false },
                (_, filename) => {
                  if (closed) return;
                  if (filename === null || filename === indexName) {
                    entry.revision += 1;
                    syncNativeTracked();
                  }
                }
              );
              nextWatcher.on('error', () => {
                if (externalIndexWatcher !== nextWatcher) return;
                clearExternalIndexWatcher();
              });
              externalIndexWatcher = nextWatcher;
            } catch {
              clearExternalIndexWatcher();
              entry.trackedIndexPath = null;
            }
          });
        syncNativeTracked();
        const watcher = watchNative(root, { recursive: true, persistent: false }, (_, name) => {
          if (name === null) {
            entry.revision += 1;
            return;
          }
          if (isGitIndexEvent(name, join(root, name))) {
            syncNativeTracked();
          }
          if (!ignoredPath(name, watchStats(name), entry.trackedFiles, entry.trackedDirs))
            entry.revision += 1;
        });
        entry.close = () => {
          closed = true;
          clearExternalIndexWatcher();
          watcher.close();
        };
        watcher.on('error', unavailable);
        entry.state = 'watching';
      } catch {
        unavailable();
      }
      return;
    }

    const entries = new Set<string>();
    const limit = this.limits.entries ?? LocalProjectChanges.entryLimit;
    let stopped = false;
    const watcher = watch(root, {
      // Chokidar 4 only forwards asynchronous fs.watch errors in persistent mode.
      // Pool eviction and plugin disposal close the native handles explicitly.
      persistent: true,
      ignoreInitial: true,
      followSymlinks: false,
      depth: 32,
      usePolling: false,
      atomic: true,
      awaitWriteFinish: { stabilityThreshold: 150, pollInterval: 50 },
      ignored: (path: string, stats?: Stats) => {
        if (stopped) return true;
        if (entry.trackedIndexPath && isExternalIndex(root, entry.trackedIndexPath)) {
          const indexDir = dirname(entry.trackedIndexPath);
          if (path === indexDir || path === entry.trackedIndexPath) return false;
          if (dirname(path) === indexDir) return true;
        } else if (entry.trackedIndexPath && path === entry.trackedIndexPath) {
          return false;
        }
        const name = relative(root, path);
        if (ignoredPath(name, stats, entry.trackedFiles, entry.trackedDirs)) return true;
        if (!stats || !name || entries.has(name)) return false;
        if (entries.size < limit) {
          entries.add(name);
          return false;
        }
        stopped = true;
        queueMicrotask(unavailable);
        return true;
      }
    });
    const watchedTargets = new Set<string>();
    let watchedExternalIndexDir: string | null = null;
    const syncTracked = () =>
      this.refreshTrackedIgnored(key, entry, ({ removed, watchTargets, indexPath }) => {
        if (stopped) return;
        if (removed.length) {
          const toUnwatch: string[] = [];
          for (const file of removed) {
            const abs = join(root, file);
            watchedTargets.delete(abs);
            toUnwatch.push(abs);
          }
          void watcher.unwatch(toUnwatch);
        }
        const toWatch: string[] = [];
        for (const target of watchTargets) {
          if (!watchedTargets.has(target)) {
            watchedTargets.add(target);
            toWatch.push(target);
          }
        }
        if (toWatch.length) watcher.add(toWatch);
        const nextExternalDir =
          indexPath && isExternalIndex(root, indexPath) ? dirname(indexPath) : null;
        if (nextExternalDir) {
          if (watchedExternalIndexDir !== nextExternalDir) {
            if (watchedExternalIndexDir) void watcher.unwatch(watchedExternalIndexDir);
            watchedExternalIndexDir = nextExternalDir;
            watcher.add(nextExternalDir);
          }
        } else if (watchedExternalIndexDir) {
          void watcher.unwatch(watchedExternalIndexDir);
          watchedExternalIndexDir = null;
        }
      });
    syncTracked();
    entry.close = () => {
      stopped = true;
      entries.clear();
      watchedTargets.clear();
      const closing = watcher.close();
      // Chokidar removes listeners during close while discovery can still report errors.
      watcher.on('error', () => {});
      return closing;
    };
    watcher.on('all', (event, path) => {
      const rel = relative(root, path);
      if (isGitIndexEvent(rel, path)) {
        syncTracked();
        if (rel.startsWith('..') || isAbsolute(rel)) {
          entry.revision += 1;
          return;
        }
      }
      if (event === 'unlink' || event === 'unlinkDir') entries.delete(rel);
      const relUnix = sep === '/' ? rel : rel.split(sep).join('/');
      if (
        ((event === 'unlink' || event === 'add') && entry.trackedFiles?.has(relUnix)) ||
        (event === 'unlinkDir' && entry.trackedDirs?.has(relUnix))
      ) {
        if (event === 'unlink' || event === 'unlinkDir') watchedTargets.delete(path);
        syncTracked();
      }
      const isDirEvent = event === 'addDir' || event === 'unlinkDir';
      if (
        ignoredPath(rel, { isDirectory: () => isDirEvent }, entry.trackedFiles, entry.trackedDirs)
      )
        return;
      entry.revision += 1;
    });
    watcher.on('ready', () => {
      if (entry.state === 'starting') entry.state = 'watching';
    });
    watcher.on('error', unavailable);
  }
  async observe(actor: ProjectActor, projectId: string) {
    if (!this.active) throw new ProjectError('project_unavailable', '文件变化监听已停用。');
    const key = `${actor.tenantId}:${actor.userId}:${projectId}`;
    let entry = this.observations.get(key);
    try {
      // Revalidate identity, project access and the chosen directory inode on every request.
      const access = await this.folders.access(actor, projectId);
      if (!this.active) throw new ProjectError('project_unavailable', '文件变化监听已停用。');
      entry = this.observations.get(key);
      if (entry && (entry.root !== access.path || (entry.retryAt ?? Infinity) <= Date.now())) {
        this.retire(key, entry);
        entry = undefined;
      }
      if (!entry) {
        // Bound dormant resources. A full watcher pool falls back to ordinary authorized reads.
        if (this.observations.size >= 32) return { state: 'unavailable' as const, revision: null };
        entry = {
          root: access.path,
          epoch: randomBytes(16).toString('hex'),
          revision: 0,
          touched: Date.now(),
          rootMtimeMs: 0,
          state: 'starting'
        };
        this.observations.set(key, entry);
        this.startWatcher(key, entry);
      }
      entry.touched = Date.now();
      await access.validate();
      // macOS can coalesce a rename and a subsequent unlink. Checking the root
      // mtime recovers direct-entry changes between client reconciliations.
      if (entry.state !== 'unavailable') {
        const observed = await lstat(entry.root).catch(() => {
          throw new ProjectError(
            'project_unavailable',
            '本地目录不可用或已被替换，请检查原文件夹。'
          );
        });
        if (!observed.isDirectory() || observed.isSymbolicLink())
          throw new ProjectError(
            'project_unavailable',
            '本地目录不可用或已被替换，请检查原文件夹。'
          );
        if (observed.mtimeMs > entry.rootMtimeMs) {
          entry.rootMtimeMs = observed.mtimeMs;
          entry.revision += 1;
        }
      }
      if (!this.active || this.observations.get(key) !== entry)
        throw new ProjectError('project_unavailable', '文件变化监听已停用。');
      return {
        state: entry.state,
        revision: entry.retryAt === undefined ? `${entry.epoch}:${entry.revision}` : null
      };
    } catch (error) {
      if (entry && this.observations.get(key) === entry) this.retire(key, entry);
      throw error;
    }
  }
  async dispose() {
    this.active = false;
    clearInterval(this.sweep);
    for (const [key, entry] of this.observations) this.retire(key, entry);
    await Promise.allSettled([...this.closing]);
  }
}
