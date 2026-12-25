import { createHash } from 'node:crypto';
import { lstat, readFile, readlink, readdir, rename, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import {
  projectFilePathSchema,
  type ProjectRecoveryEntry,
  type ProjectRecoveryReview
} from '@keeco/contracts';
import { ProjectError } from '@keeco/session/portable';
import { workspacePathFilter } from './project-workspace-paths.js';

/** Runtime inventory for one project, outside the command-writable workspace.
 * Paths identify filesystem nodes; this does not allocate application entities. */
type Pending = { path: string; reason: string }[];
type ExecutionBaseline = Record<string, { kind: 'directory' } | { digest: string }>;
type Observed = ProjectRecoveryEntry & { stamp: unknown[] };
const hash = (value: string | Buffer) => createHash('sha256').update(value).digest('hex');
const contains = (parent: string, child: string) =>
  parent === child || child.startsWith(`${parent}/`);

export class ProjectWorkspaceRecovery {
  private readonly journal: string;
  constructor(
    private readonly directory: string,
    private readonly safe: (target: string) => Promise<void>
  ) {
    this.journal = `${directory}.recovery.json`;
  }
  private get executionJournal() {
    return `${this.directory}.execution.json`;
  }
  async hasExecution() {
    try {
      await lstat(this.executionJournal);
      return true;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return false;
      throw error;
    }
  }
  /** Publish before invoking any command; the sandbox cannot modify this file. */
  async beginExecution(baseline: ExecutionBaseline) {
    const value = JSON.stringify(baseline);
    if (Buffer.byteLength(value) > 16_777_216)
      throw new Error('project_execution_baseline_too_large');
    await writeFile(`${this.executionJournal}.tmp`, value, { mode: 0o600 });
    await rename(`${this.executionJournal}.tmp`, this.executionJournal);
  }
  async finishExecution() {
    await rm(this.executionJournal, { force: true });
  }
  /** Caller holds the project lock and has stopped its surviving containers.
   * Never infer success, write the database, or replay the interrupted command. */
  async recoverExecution(
    ignored: (name: string) => boolean,
    reason = '执行中断，文件变化尚未确认同步',
    additionalManagedPaths: readonly string[] = []
  ) {
    if (!(await this.hasExecution())) return;
    if ((await lstat(this.executionJournal)).size > 16_777_216)
      throw new Error('project_execution_baseline_too_large');
    const parsed: unknown = JSON.parse(await readFile(this.executionJournal, 'utf8'));
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed))
      throw new Error('project_execution_baseline_invalid');
    const baseline = new Map(Object.entries(parsed as ExecutionBaseline));
    for (const [relative, entry] of baseline)
      if (
        !projectFilePathSchema.safeParse(relative).success ||
        !entry ||
        typeof entry !== 'object' ||
        (!('kind' in entry && entry.kind === 'directory') &&
          !('digest' in entry && /^[a-f0-9]{64}$/.test(entry.digest)))
      )
        throw new Error('project_execution_baseline_invalid');
    const changed = new Set<string>();
    // Preserve the original managed inventory as baseline entries are consumed.
    // Generated-content exclusions must not hide an interrupted managed file.
    const ignoredPath = workspacePathFilter(
      [...baseline.keys(), ...additionalManagedPaths],
      ignored
    );
    const addedParents = new Set<string>();
    for (const relative of additionalManagedPaths) {
      if (!projectFilePathSchema.safeParse(relative).success)
        throw new Error('project_execution_path_invalid');
      const parts = relative.split('/');
      for (let count = 1; count < parts.length; count++)
        addedParents.add(parts.slice(0, count).join('/'));
    }
    let visited = 0;
    let hashedBytes = 0;
    const visit = async (relative: string, root: string): Promise<void> => {
      if (!projectFilePathSchema.safeParse(relative).success)
        throw new Error('project_execution_path_invalid');
      if (++visited > 5000) {
        changed.add(root);
        return;
      }
      const target = path.join(this.directory, relative);
      await this.safe(path.dirname(target));
      let info;
      try {
        info = await lstat(target);
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
        changed.add(relative);
        return;
      }
      const base = baseline.get(relative);
      baseline.delete(relative);
      if (info.isDirectory() && ((base && 'kind' in base) || addedParents.has(relative))) {
        for (const name of await readdir(target)) {
          if (ignoredPath(`${relative}/${name}`)) continue;
          await visit(`${relative}/${name}`, root);
          if (changed.has(root)) break;
        }
      } else if (
        info.isFile() &&
        info.nlink === 1 &&
        base &&
        'digest' in base &&
        info.size <= 1_048_576 &&
        hashedBytes + info.size <= 33_554_432
      ) {
        hashedBytes += info.size;
        if (hash(await readFile(target)) !== base.digest) changed.add(relative);
      } else changed.add(relative);
    };
    const roots = (await readdir(this.directory)).filter((name) => !ignoredPath(name));
    if (roots.length > 5000) throw new Error('project_execution_inventory_too_large');
    for (const root of roots) await visit(root, root);
    // Anything not observed is missing or beneath a changed/truncated subtree.
    // Capture normalizes replaced ancestors without following their targets.
    for (const relative of baseline.keys())
      if (!ignoredPath(relative) && ![...changed].some((parent) => contains(parent, relative)))
        changed.add(relative);
    await this.capture(
      [...changed].map((relative) => ({
        path: relative,
        reason
      }))
    );
    // If publishing fails, retain the baseline for the next recovery attempt.
    await this.finishExecution();
  }
  private async pending(): Promise<Pending> {
    try {
      if ((await lstat(this.journal)).size > 2_097_152)
        throw new Error('project_recovery_inventory_too_large');
      const value = JSON.parse(await readFile(this.journal, 'utf8')) as Pending;
      if (
        !Array.isArray(value) ||
        value.length > 5000 ||
        value.some(
          (entry) =>
            !projectFilePathSchema.safeParse(entry.path).success || typeof entry.reason !== 'string'
        )
      )
        throw new Error('project_recovery_inventory_invalid');
      return value;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return [];
      throw error;
    }
  }
  private async publish(entries: Pending) {
    if (entries.length > 5000 || Buffer.byteLength(JSON.stringify(entries)) > 2_097_152)
      throw new Error('project_recovery_inventory_too_large');
    const temporary = `${this.journal}.tmp`;
    await writeFile(temporary, JSON.stringify(entries), { mode: 0o600 });
    await rename(temporary, this.journal);
  }
  async capture(entries: Pending) {
    entries = await Promise.all(
      entries
        .filter((entry) => projectFilePathSchema.safeParse(entry.path).success)
        .map(async (entry) => {
          const parts = entry.path.split('/');
          for (let index = 1; index < parts.length; index++) {
            const parent = parts.slice(0, index).join('/');
            try {
              const info = await lstat(path.join(this.directory, parent));
              if (!info.isDirectory() || info.isSymbolicLink()) return { ...entry, path: parent };
            } catch (error) {
              if ((error as NodeJS.ErrnoException).code === 'ENOENT') break;
              throw error;
            }
          }
          return entry;
        })
    );
    const previous = await this.pending();
    const unique = new Map(
      [...previous, ...entries]
        .filter((entry) => projectFilePathSchema.safeParse(entry.path).success)
        .map((entry) => [entry.path, entry])
    );
    const sorted = [...unique.values()].sort((a, b) => a.path.length - b.path.length);
    const roots: Pending = [];
    for (const entry of sorted)
      if (!roots.some((parent) => contains(parent.path, entry.path))) roots.push(entry);
    if (roots.length) await this.publish(roots);
  }
  async hasPending() {
    return (await this.pending()).length > 0;
  }
  async requireResolved() {
    if ((await this.pending()).length)
      throw new ProjectError(
        'project_conflict',
        '有未处理的执行结果，请在项目文件标签页的“同步冲突”中核对后继续。'
      );
  }
  async review(): Promise<ProjectRecoveryReview> {
    const pending = await this.pending();
    const observed: Observed[] = [];
    let truncated = false,
      totalBytes = 0;
    const visit = async (relative: string, reason: string) => {
      if (observed.length >= 5000) {
        truncated = true;
        return;
      }
      const target = path.join(this.directory, relative);
      // A final symlink is displayed as unsupported and may be explicitly
      // discarded. Its target is never read; ancestors must remain real dirs.
      await this.safe(path.dirname(target));
      let info;
      try {
        info = await lstat(target);
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
        observed.push({ path: relative, reason, kind: 'missing', size: 0, stamp: [] });
        return;
      }
      const entry: Observed = {
        path: relative,
        reason,
        kind: info.isDirectory()
          ? 'directory'
          : info.isFile() && info.nlink === 1
            ? 'file'
            : 'unsupported',
        size: info.size,
        stamp: [info.dev, info.ino, info.mode, info.size, info.mtimeMs, info.ctimeMs]
      };
      observed.push(entry);
      if (info.isSymbolicLink()) entry.stamp.push(await readlink(target));
      if (entry.kind === 'file' && info.size <= 1_048_576 && totalBytes + info.size <= 33_554_432) {
        const bytes = await readFile(target);
        totalBytes += bytes.length;
        entry.stamp.push(hash(bytes));
      }
      if (info.isDirectory()) {
        const names = (await readdir(target)).sort();
        for (const name of names) {
          if (observed.length >= 5000) {
            truncated = true;
            break;
          }
          await visit(`${relative}/${name}`, reason);
        }
      }
    };
    for (const entry of pending) await visit(entry.path, entry.reason);
    return {
      available: true,
      revision: hash(JSON.stringify([pending, observed, truncated])),
      truncated,
      entries: observed.map(({ stamp: _stamp, ...entry }) => entry)
    };
  }
  async selected(relative: string, revision?: string) {
    const review = await this.review();
    if (revision !== undefined && review.revision !== revision)
      throw new ProjectError(
        'project_file_version_conflict',
        '未同步结果已变化，请刷新后重新核对。'
      );
    const entry = review.entries.find((item) => item.path === relative);
    if (!entry) throw new ProjectError('project_file_not_found', '未同步结果不存在。');
    return { review, entry };
  }
  async bytes(relative: string, limit = 1_048_576) {
    const { entry } = await this.selected(relative);
    if (entry.kind !== 'file')
      throw new ProjectError('project_file_invalid_path', '请选择执行结果中的文件。');
    if (entry.size > limit)
      throw new ProjectError('project_file_too_large', '执行结果超过项目单文件上限，未写入项目。');
    const target = path.join(this.directory, relative);
    await this.safe(target);
    const bytes = await readFile(target);
    if (bytes.length > limit)
      throw new ProjectError('project_file_too_large', '文件超过项目单文件上限。');
    return bytes;
  }
  async discard(relative: string, revision: string) {
    const { review, entry } = await this.selected(relative, revision);
    if (review.truncated && entry.kind === 'directory')
      throw new ProjectError('project_conflict', '目录内容未完整读取，请先逐项处理文件。');
    const target = path.join(this.directory, relative);
    await this.safe(path.dirname(target));
    await rm(target, { recursive: entry.kind === 'directory', force: true });
    // A crash after removal leaves a visible missing item, rather than hiding
    // an unfinished decision. Repeating an explicit discard remains safe.
    await this.publish((await this.pending()).filter((item) => !contains(relative, item.path)));
  }
}
