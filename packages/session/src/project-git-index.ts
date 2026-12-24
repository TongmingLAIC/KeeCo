import { readGitBytes as bytes } from './project-git-files.js';
import { createHash, randomBytes } from 'node:crypto';
import { lstat, open, rename, rm, utimes, writeFile, type FileHandle } from 'node:fs/promises';
import { join } from 'node:path';
import {
  parseProjectGitStatus,
  type ProjectGitConflictReview,
  type ProjectGitConflictVersion,
  type ProjectGitConflictResolve,
  type ProjectGitIndexReview,
  type ProjectGitCommit,
  type ProjectGitCommitReview,
  type ProjectGitCommitResult,
  type ProjectGitIndexUpdate
} from '@keeco/contracts';
import { ProjectError, ProjectGitPreconditionError } from './project-errors.js';
import { allowedCodePath } from './project-code-path.js';

export interface ProjectGitCommandResult {
  text: string;
  exitCode: number;
  stderr?: string;
}
export interface ProjectGitIndexPort {
  root: string;
  gitDir: string;
  commonDir?: string;
  identity: string;
  commitDefaults?(): Promise<Record<string, string>>;
  validate(): Promise<void>;
  /** Publish through the filesystem view used by Git (important for VM bind mounts). */
  publishIndex?(): Promise<void>;
  /** Environment contains only the trusted temporary index path. */
  run(
    args: string[],
    indexFile?: string,
    author?: { name: string; email: string; preserveAuthor?: boolean }
  ): Promise<ProjectGitCommandResult>;
}
const hash = (data: Buffer | string) => createHash('sha256').update(data).digest('hex');
const missing = (error: unknown) => (error as NodeJS.ErrnoException).code === 'ENOENT';
const revisionConflictMessage = '文件或 Git 状态已变化，请刷新差异后重试。';
const changed = () => new ProjectError('project_conflict', revisionConflictMessage);
const unavailable = () => new ProjectError('project_unavailable', 'Git 索引不可用或超出读取限制。');
const MAX_INDEX = 16 * 1024 * 1024;
const MAX_FILE = 1024 * 1024;

// Git uses the index timestamp to decide when cached file stats need a content
// check. A copy may use an earlier timestamp, but a newer one can hide edits.
async function gitIndexTimestamp(path: string) {
  return Math.floor((await lstat(path)).mtimeMs / 1000);
}

async function releaseLock(file: FileHandle, path: string) {
  const owned = await file.stat();
  await file.close();
  try {
    const current = await lstat(path);
    if (current.dev === owned.dev && current.ino === owned.ino) await rm(path);
  } catch (error) {
    if (!missing(error)) throw error;
  }
}

/** Index edits never run repository hooks or write working-tree content. */
export class ProjectGitIndex {
  constructor(private readonly port: ProjectGitIndexPort) {}

  private async command(
    args: string[],
    indexFile?: string,
    author?: { name: string; email: string; preserveAuthor?: boolean }
  ) {
    await this.port.validate();
    const result = await this.port.run(args, indexFile, author);
    await this.port.validate();
    if (result.exitCode !== 0)
      throw new ProjectError('project_conflict', 'Git 操作未完成，请刷新并检查仓库状态。');
    return result.text;
  }

  private async source(path: string): Promise<string | null> {
    if (!allowedCodePath(path)) return null;
    try {
      let directory = this.port.root;
      for (const part of path.split('/').slice(0, -1)) {
        directory = join(directory, part);
        const info = await lstat(directory);
        if (!info.isDirectory() || info.isSymbolicLink()) return null;
      }
      const content = await bytes(join(this.port.root, path), MAX_FILE);
      if (!content) return 'absent';
      const info = await lstat(join(this.port.root, path));
      return `${info.mode & 0o777}:${hash(content)}`;
    } catch (error) {
      if (missing(error)) return 'absent';
      if (error instanceof ProjectError && error.code === 'project_conflict') throw error;
      return null;
    }
  }

  private async snapshot(forCommit = false) {
    await this.port.validate();
    const indexPath = join(this.port.gitDir, 'index');
    const index = await bytes(indexPath, MAX_INDEX);
    const status = await this.command([
      'status',
      '--porcelain=v1',
      '-z',
      '--branch',
      forCommit ? '--untracked-files=no' : '--untracked-files=all',
      '--ignore-submodules=all'
    ]);
    const parsed = parseProjectGitStatus(status);
    if (
      parsed.incomplete ||
      (forCommit ? parsed.changes.filter((entry) => entry.staged).length : parsed.changes.length) >
        500
    )
      throw new ProjectError('project_file_quota', '变更超过 500 个文件，请缩小仓库变更后操作。');
    const head = await this.port.run(['rev-parse', '--verify', 'HEAD']);
    // Unborn HEAD is valid; other repository errors are detected by status/index reads.
    const sources: [string, string | null][] = [];
    const paths = forCommit
      ? []
      : [
          ...new Set(
            parsed.changes.flatMap((entry) => [
              entry.path,
              ...(entry.originalPath ? [entry.originalPath] : [])
            ])
          )
        ].sort();
    if (paths.length > 500) throw unavailable();
    // Bound the total source read even when every changed file reaches its own cap.
    let total = 0;
    for (const path of paths) {
      const source = await this.source(path);
      if (source && source !== 'absent') {
        total += (await lstat(join(this.port.root, path))).size;
        if (total > 32 * 1024 * 1024) throw unavailable();
      }
      sources.push([path, source]);
    }
    const safe = new Map(sources);
    const attributePaths = new Set<string>(forCommit ? [] : ['.gitattributes']);
    for (const path of paths) {
      if (safe.get(path) === null) continue;
      const segments = path.split('/').slice(0, -1);
      for (let index = 1; index <= segments.length; index++)
        attributePaths.add(segments.slice(0, index).join('/') + '/.gitattributes');
    }
    const attributes: [string, string][] = [];
    for (const path of [...attributePaths].sort()) {
      const value = await this.source(path);
      if (value === null)
        throw new ProjectError(
          'project_unavailable',
          'Git 属性文件不可读取，请检查文件权限和大小。'
        );
      if (value !== 'absent') total += (await lstat(join(this.port.root, path))).size;
      if (total > 32 * 1024 * 1024) throw unavailable();
      attributes.push([path, value]);
    }
    let repositoryAttributes = '';
    try {
      if (!forCommit) {
        const info = join(this.port.commonDir ?? this.port.gitDir, 'info');
        const directory = await lstat(info);
        if (!directory.isDirectory() || directory.isSymbolicLink()) throw unavailable();
        repositoryAttributes = hash((await bytes(join(info, 'attributes'), MAX_FILE)) ?? '');
      }
    } catch (error) {
      if (!missing(error)) throw error;
    }
    if (hash((await bytes(indexPath, MAX_INDEX)) ?? '') !== hash(index ?? '')) throw changed();
    await this.port.validate();
    const eligible = (entry: (typeof parsed.changes)[number]) =>
      !entry.conflicted &&
      safe.get(entry.path) !== null &&
      (!entry.originalPath || safe.get(entry.originalPath) !== null);
    const review: ProjectGitIndexReview = {
      revision: forCommit
        ? hash(JSON.stringify([this.port.identity, head.exitCode, head.text, hash(index ?? '')]))
        : hash(
            JSON.stringify([
              this.port.identity,
              status,
              head.exitCode,
              head.text,
              hash(index ?? ''),
              sources,
              attributes,
              repositoryAttributes
            ])
          ),
      stagePaths: parsed.changes
        .filter((entry) => eligible(entry) && (entry.unstaged || entry.untracked))
        .map((entry) => entry.path),
      // Removing an index entry does not read/write its working-tree counterpart.
      unstagePaths: parsed.changes
        .filter(
          (entry) =>
            entry.staged &&
            !entry.conflicted &&
            allowedCodePath(entry.path) &&
            (!entry.originalPath || allowedCodePath(entry.originalPath))
        )
        .map((entry) => entry.path),
      blockedPaths: parsed.changes.filter((entry) => !eligible(entry)).map((entry) => entry.path)
    };
    return {
      review,
      parsed,
      index,
      sources: safe,
      head: head.exitCode === 0 ? head.text.trim() : null
    };
  }

  /** Repository/index authority for checkout; working edits remain Git's responsibility. */
  async branchState() {
    const state = await this.snapshot(true);
    return {
      revision: state.review.revision,
      head: state.head,
      conflicted: state.parsed.changes.some((entry) => entry.conflicted)
    };
  }

  async operationState() {
    const state = await this.snapshot();
    return {
      revision: state.review.revision,
      head: state.head,
      changes: state.parsed.changes,
      unsafePaths: [...state.sources].filter(([, source]) => source === null).map(([path]) => path)
    };
  }

  async review() {
    return (await this.snapshot()).review;
  }

  private textVersion(text: string): ProjectGitConflictVersion {
    // The command port transports UTF-8 text. Never present replacement-decoded bytes as source.
    if (/[\0\uFFFD]/.test(text))
      return { state: 'unavailable', reason: '二进制或非 UTF-8 内容，无法显示文本预览。' };
    return { state: 'text', text };
  }

  async conflict(path: string): Promise<ProjectGitConflictReview> {
    if (!allowedCodePath(path))
      throw new ProjectError('project_file_invalid_path', '此文件不在可读取的项目路径内。');
    const initial = await this.snapshot();
    if (!initial.parsed.changes.some((entry) => entry.path === path && entry.conflicted))
      throw changed();
    const listing = await this.command(['ls-files', '--unmerged', '-z', '--', path]);
    const stages = new Map<number, ProjectGitConflictVersion>();
    if (!listing.endsWith('\0')) throw changed();
    for (const record of listing.slice(0, -1).split('\0')) {
      const match = /^(\d{6}) ([a-f0-9]{40}|[a-f0-9]{64}) ([123])\t([\s\S]+)$/.exec(record);
      if (!match || match[4] !== path || stages.has(Number(match[3]))) throw changed();
      const [, mode, oid, stage] = match;
      let version: ProjectGitConflictVersion;
      if (!['100644', '100755'].includes(mode!)) {
        version = { state: 'unavailable', reason: '此版本是符号链接或子模块，无法显示文本预览。' };
      } else {
        const size = Number((await this.command(['cat-file', '-s', oid!])).trim());
        if (!Number.isSafeInteger(size) || size < 0) throw unavailable();
        version =
          size > MAX_FILE
            ? { state: 'unavailable', reason: '此版本超过 1 MiB，无法显示完整文本预览。' }
            : this.textVersion(await this.command(['cat-file', 'blob', oid!]));
        if (version.state === 'text' && Buffer.byteLength(version.text!, 'utf8') !== size)
          throw unavailable();
      }
      stages.set(Number(stage), { ...version, oid: oid!, mode: mode! });
    }
    const source = initial.sources.get(path);
    let working: ProjectGitConflictVersion;
    if (source === 'absent') working = { state: 'absent' };
    else if (!source)
      working = { state: 'unavailable', reason: '文件超出读取限制或不是可访问的普通文件。' };
    else {
      const content = await bytes(join(this.port.root, path), MAX_FILE);
      if (!content || !source.endsWith(':' + hash(content))) throw changed();
      working = this.textVersion(content.toString('utf8'));
    }
    let hasMarkers = false;
    if (working.state === 'text') {
      const attribute = (
        await this.command(['check-attr', '-z', 'conflict-marker-size', '--', path])
      ).split('\0');
      if (
        attribute.length !== 4 ||
        attribute[0] !== path ||
        attribute[1] !== 'conflict-marker-size' ||
        attribute[3] !== ''
      )
        throw unavailable();
      const configured = Number(attribute[2]);
      const markerSize =
        Number.isInteger(configured) && configured > 0 && configured <= 2_147_483_647
          ? configured
          : 7;
      if (markerSize <= MAX_FILE) {
        const marker = new RegExp(
          `^(?:<{${markerSize},}|={${markerSize},}|>{${markerSize},}|\\|{${markerSize},})(?: |\\r?$)`,
          'm'
        );
        hasMarkers = marker.test(working.text ?? '');
      }
    }
    if ((await this.snapshot()).review.revision !== initial.review.revision) throw changed();
    const absent: ProjectGitConflictVersion = { state: 'absent' };
    return {
      path,
      revision: initial.review.revision,
      base: stages.get(1) ?? absent,
      current: stages.get(2) ?? absent,
      incoming: stages.get(3) ?? absent,
      working,
      canResolve: Boolean(source),
      hasMarkers
    };
  }

  async resolveConflict(input: ProjectGitConflictResolve) {
    const review = await this.conflict(input.path);
    if (review.revision !== input.expectedRevision)
      throw new ProjectGitPreconditionError(revisionConflictMessage);
    if (!review.canResolve)
      throw new ProjectError(
        'project_unavailable',
        '当前文件不能安全暂存，请检查文件类型、权限和大小。'
      );
    if (review.hasMarkers && !input.acknowledgeMarkers)
      throw new ProjectGitPreconditionError(
        '文件仍含冲突标记，请先编辑保存，或明确确认保留这些标记。'
      );
    const initial = await this.snapshot();
    if (initial.review.revision !== input.expectedRevision)
      throw new ProjectGitPreconditionError(revisionConflictMessage);
    await this.publishUpdate(
      initial,
      {
        action: 'stage',
        paths: [input.path],
        expectedRevision: input.expectedRevision
      },
      [input.path]
    );
    return { path: input.path, deleted: review.working.state === 'absent' };
  }

  private async commitReviewFor(
    snapshot: Awaited<ReturnType<ProjectGitIndex['snapshot']>>
  ): Promise<ProjectGitCommitReview> {
    const defaults = (await this.port.commitDefaults?.()) ?? {};
    const configuration = await this.command([
      'config',
      '--local',
      '--no-includes',
      '--null',
      '--list'
    ]);
    const local = new Map(
      configuration
        .split('\0')
        .filter(Boolean)
        .map((record) => {
          const separator = record.indexOf('\n');
          return [record.slice(0, separator), record.slice(separator + 1)] as const;
        })
    );
    const config = (key: string) => local.get(key) ?? defaults[key] ?? '';
    const branch = await this.port.run(['symbolic-ref', '-q', 'HEAD']);
    const ref = branch.exitCode === 0 ? branch.text.trim() : '';
    const paths = snapshot.parsed.changes
      .filter((entry) => entry.staged)
      .map((entry) => entry.path);
    let unavailableReason: string | undefined;
    if (!ref.startsWith('refs/heads/'))
      unavailableReason = '当前未位于分支上，请先创建或切换到分支。';
    else if (!paths.length) unavailableReason = '请先暂存要提交的文件。';
    else if (snapshot.parsed.changes.some((entry) => entry.conflicted))
      unavailableReason = '请先解决合并冲突。';
    else if (paths.some((path) => !snapshot.review.unstagePaths.includes(path)))
      unavailableReason = '暂存区包含当前不可访问的文件，无法提交。';
    const exists = async (path: string) => {
      try {
        await lstat(path);
        return true;
      } catch (error) {
        if (missing(error)) return false;
        throw error;
      }
    };
    for (const name of [
      'MERGE_HEAD',
      'CHERRY_PICK_HEAD',
      'REVERT_HEAD',
      'rebase-merge',
      'rebase-apply'
    ]) {
      if (await exists(join(this.port.gitDir, name)))
        unavailableReason = '仓库有尚未结束的合并、变基或拣选操作，请先完成该操作。';
    }
    const signing = local.get('commit.gpgsign') ?? defaults['commit.gpgsign'];
    if (signing !== undefined && !/^(false|no|off|0)$/i.test(signing.trim()))
      unavailableReason = '此仓库配置了签名提交，当前面板尚未接入签名能力。';
    if (Object.keys(defaults).some((key) => /^(include\.|includeif\.)/i.test(key)))
      unavailableReason =
        'Git 配置引用了其他文件，当前面板无法确认提交要求。请使用已配置的 Git 工具提交。';
    const hooks = join(this.port.commonDir ?? this.port.gitDir, 'hooks');
    const hookPath = config('core.hookspath');
    const hooksDisabled = hookPath === '/dev/null' || hookPath.toUpperCase() === 'NUL';
    if (hookPath && !hooksDisabled)
      unavailableReason =
        '此仓库使用自定义 Git 钩子，当前面板暂不支持运行。请使用仓库已有的 Git 工具提交。';
    if (!hooksDisabled && (await exists(hooks))) {
      const directory = await lstat(hooks);
      if (!directory.isDirectory() || directory.isSymbolicLink())
        unavailableReason = 'Git 钩子目录不可验证。';
      else
        for (const name of [
          'pre-commit',
          'prepare-commit-msg',
          'commit-msg',
          'post-commit',
          'reference-transaction'
        ]) {
          if (await exists(join(hooks, name)))
            unavailableReason =
              '此仓库配置了提交钩子，当前面板暂不支持运行。请使用仓库已有的 Git 工具提交。';
        }
    }
    const author = { name: config('user.name'), email: config('user.email') };
    return {
      revision: hash(
        JSON.stringify([snapshot.review.revision, ref, paths, author, unavailableReason])
      ),
      branch: ref.startsWith('refs/heads/') ? ref.slice(11) : null,
      paths,
      author,
      ...(unavailableReason ? { unavailableReason } : {})
    };
  }

  async commitReview() {
    return this.commitReviewFor(await this.snapshot(true));
  }

  async commit(input: ProjectGitCommit): Promise<ProjectGitCommitResult> {
    const initial = await this.snapshot(true);
    const preview = await this.commitReviewFor(initial);
    if (preview.revision !== input.expectedRevision)
      throw new ProjectGitPreconditionError(revisionConflictMessage);
    if (preview.unavailableReason || !preview.branch)
      throw new ProjectError('project_conflict', preview.unavailableReason ?? '当前分支不可提交。');
    const temporary = join(this.port.gitDir, `keeco-index-${randomBytes(16).toString('hex')}`);
    const lockPath = join(this.port.gitDir, 'index.lock');
    let lock: FileHandle | undefined;
    try {
      // Freeze the real index; Git owns reference locking and the final branch compare-and-swap.
      try {
        lock = await open(lockPath, 'wx', 0o600);
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === 'EEXIST')
          throw new ProjectError('project_busy', '另一个 Git 操作正在使用仓库，请稍后刷新重试。');
        throw error;
      }
      const current = await this.snapshot(true);
      const checked = await this.commitReviewFor(current);
      if (
        checked.unavailableReason ||
        checked.revision !== input.expectedRevision ||
        checked.branch !== preview.branch
      )
        throw changed();
      if (!current.index) throw changed();
      await writeFile(temporary, current.index, { flag: 'wx', mode: 0o600 });
      const tree = (await this.command(['write-tree'], temporary)).trim();
      const created = await this.port.run(
        [
          'commit-tree',
          tree,
          ...(current.head ? ['-p', current.head] : []),
          '-m',
          input.message,
          '--no-gpg-sign'
        ],
        temporary,
        input.author
      );
      await this.port.validate();
      if (created.exitCode !== 0)
        throw new ProjectError('project_conflict', '提交对象创建失败，请检查提交身份和仓库状态。');
      const commit = created.text.trim();
      if (!/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(commit)) throw unavailable();
      const beforePublish = await this.commitReviewFor(current);
      if (beforePublish.unavailableReason || beforePublish.revision !== preview.revision)
        throw changed();
      // Compare-and-swap the exact reviewed branch; never move another ref or stage working edits.
      await this.command(
        [
          'update-ref',
          '-m',
          `commit: ${input.message.split('\n')[0]}`,
          `refs/heads/${preview.branch}`,
          commit,
          current.head ?? '0'.repeat(commit.length)
        ],
        undefined,
        input.author
      );
      return { commit, branch: preview.branch, paths: preview.paths };
    } finally {
      if (lock) await releaseLock(lock, lockPath);
      await rm(temporary, { force: true });
      await rm(`${temporary}.lock`, { force: true });
    }
  }

  async update(input: ProjectGitIndexUpdate) {
    const initial = await this.snapshot();
    if (initial.review.revision !== input.expectedRevision)
      throw new ProjectGitPreconditionError(revisionConflictMessage);
    const allowed = new Set(
      input.action === 'stage' ? initial.review.stagePaths : initial.review.unstagePaths
    );
    if (input.paths.some((path) => !allowed.has(path)))
      throw new ProjectError(
        'project_file_invalid_path',
        '所选文件不能执行此 Git 操作，请刷新变更列表。'
      );
    const paths = [
      ...new Set(
        input.paths.flatMap((path) => {
          const entry = initial.parsed.changes.find((entry) => entry.path === path)!;
          return [path, ...(entry.originalPath ? [entry.originalPath] : [])];
        })
      )
    ];
    return this.publishUpdate(initial, input, paths);
  }

  private async publishUpdate(
    initial: Awaited<ReturnType<ProjectGitIndex['snapshot']>>,
    input: ProjectGitIndexUpdate,
    paths: string[]
  ) {
    // This is an internal temporary filename, never a data entity identifier.
    const temporary = join(this.port.gitDir, `keeco-index-${randomBytes(16).toString('hex')}`);
    const lockPath = join(this.port.gitDir, 'index.lock');
    let lock;
    try {
      if (initial.index) {
        const timestamp = await gitIndexTimestamp(join(this.port.gitDir, 'index'));
        await writeFile(temporary, initial.index, { flag: 'wx', mode: 0o600 });
        await utimes(temporary, timestamp, timestamp);
      } else await this.command(['read-tree', '--empty'], temporary);
      // Keep each sandbox command below its argv limit; the final publication remains atomic.
      for (let offset = 0; offset < paths.length; offset += 40) {
        const batch = paths.slice(offset, offset + 40);
        if (input.action === 'stage') await this.command(['add', '-A', '--', ...batch], temporary);
        else if (initial.head)
          await this.command(['reset', '-q', initial.head, '--', ...batch], temporary);
        else
          await this.command(
            ['rm', '--cached', '-f', '--ignore-unmatch', '--', ...batch],
            temporary
          );
      }
      await this.command(['ls-files', '--stage', '-z', '--', ...paths.slice(0, 40)], temporary);
      // Respect native Git's exclusive index lock, including commands outside KeeCo.
      try {
        lock = await open(lockPath, 'wx', 0o600);
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === 'EEXIST')
          throw new ProjectError('project_busy', '另一个 Git 操作正在使用索引，请稍后刷新重试。');
        throw error;
      }
      const current = await this.snapshot();
      if (current.review.revision !== input.expectedRevision) throw changed();
      const replacement = await bytes(temporary, MAX_INDEX);
      if (!replacement) throw unavailable();
      const timestamp = await gitIndexTimestamp(temporary);
      await lock.writeFile(replacement);
      await lock.utimes(timestamp, timestamp);
      await lock.sync();
      await this.port.validate();
      // Publish only the reviewed result; working files and unrelated staged paths stay intact.
      if (this.port.publishIndex) await this.port.publishIndex();
      else await rename(lockPath, join(this.port.gitDir, 'index'));
      await lock.close();
      lock = undefined;
      return { action: input.action, paths: input.paths };
    } finally {
      if (lock) await releaseLock(lock, lockPath);
      await rm(temporary, { force: true });
      await rm(`${temporary}.lock`, { force: true });
    }
  }
}
