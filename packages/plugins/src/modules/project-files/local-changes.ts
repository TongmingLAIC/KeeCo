import { randomBytes } from 'node:crypto';
import { lstat } from 'node:fs/promises';
import type { Stats } from 'node:fs';
import { relative, sep } from 'node:path';
import { watch, type FSWatcher, type WatchOptions } from 'chokidar';
import { ProjectError, type ProjectActor } from '../sessions/index.js';
import type { LocalProjectFolders } from '../projects/local-folders.js';

type Observation = {
  root: string;
  watcher: FSWatcher;
  epoch: string;
  revision: number;
  touched: number;
  rootMtimeMs: number;
  retryAt?: number;
  state: 'starting' | 'watching' | 'unavailable';
};
const ignoredDirectories = new Set(['node_modules', 'dist', 'target', '__pycache__']);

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
    private readonly folders: Pick<LocalProjectFolders, 'access'>,
    private readonly limits: { entries?: number } = {}
  ) {
    this.sweep = setInterval(() => {
      const horizon = Date.now() - 60_000;
      for (const [key, entry] of this.observations)
        if (entry.touched < horizon) this.retire(key, entry);
    }, 15_000);
    this.sweep.unref();
  }
  private retire(key: string, entry: Observation) {
    if (this.observations.get(key) === entry) this.observations.delete(key);
    this.closeWatcher(entry.watcher);
  }
  private closeWatcher(watcher: FSWatcher) {
    const closing = watcher.close().finally(() => this.closing.delete(closing));
    this.closing.add(closing);
    void closing.catch(() => {});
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
        const root = access.path;
        const entries = new Set<string>();
        const limit = this.limits.entries ?? LocalProjectChanges.entryLimit;
        let stopped = false;
        const unavailable = () => {
          if (created.state === 'unavailable') return;
          stopped = true;
          created.state = 'unavailable';
          created.retryAt = Date.now() + 60_000;
          entries.clear();
          this.closeWatcher(watcher);
        };
        // Chokidar 4 watches filesystem events through Node's fs.watch.
        // Count admitted paths as it discovers them so observers never scan
        // or sort the watched tree to check its size.
        const ignored = (path: string, stats?: Stats) => {
          if (stopped) return true;
          const name = relative(root, path);
          const parts = name.split(sep);
          if (
            parts.some((part) => ignoredDirectories.has(part)) ||
            (parts[0] === '.git' &&
              (['objects', 'logs'].includes(parts[1] ?? '') || path.endsWith('.lock')))
          )
            return true;
          if (!stats || !name || entries.has(name)) return false;
          if (entries.size < limit) {
            entries.add(name);
            return false;
          }
          // Finish the current discovery callback before closing the watcher.
          stopped = true;
          queueMicrotask(unavailable);
          return true;
        };
        const watcher = watch(root, {
          persistent: false,
          ignoreInitial: true,
          followSymlinks: false,
          depth: 32,
          usePolling: false,
          atomic: true,
          awaitWriteFinish: { stabilityThreshold: 150, pollInterval: 50 },
          ignored: ignored as NonNullable<WatchOptions['ignored']>
        });
        const created: Observation = {
          root,
          watcher,
          epoch: randomBytes(16).toString('hex'),
          revision: 0,
          touched: Date.now(),
          rootMtimeMs: 0,
          state: 'starting'
        };
        this.observations.set(key, created);
        watcher.on('all', (event, path) => {
          if (event === 'unlink' || event === 'unlinkDir') entries.delete(relative(root, path));
          created.revision += 1;
        });
        watcher.on('ready', () => {
          if (created.state === 'starting') created.state = 'watching';
        });
        watcher.on('error', unavailable);
        entry = created;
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
