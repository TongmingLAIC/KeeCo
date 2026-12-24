import { createHash } from 'node:crypto';
import { lstat, readdir } from 'node:fs/promises';
import { join } from 'node:path';
import {
  projectGitOperationActionSchema,
  type ProjectGitOperationAction,
  type ProjectGitOperationKind,
  type ProjectGitOperationReview,
  type ProjectGitOperationResult
} from '@keeco/contracts';
import { ProjectError, ProjectGitPreconditionError } from './project-errors.js';
import { ProjectGitIndex, type ProjectGitIndexPort } from './project-git-index.js';
import { readGitBytes } from './project-git-files.js';
import { allowedCodePath } from './project-code-path.js';

const digest = (value: unknown) => createHash('sha256').update(JSON.stringify(value)).digest('hex');
const revisionConflictMessage = 'Git 操作或文件已变化，请重新核对后操作。';
const stale = () => new ProjectError('project_conflict', revisionConflictMessage);
const unavailable = (message: string) => new ProjectError('project_unavailable', message);
const roots = [
  'MERGE_HEAD',
  'MERGE_MSG',
  'MERGE_MODE',
  'MERGE_AUTOSTASH',
  'CHERRY_PICK_HEAD',
  'REVERT_HEAD',
  'REBASE_HEAD',
  'AUTO_MERGE',
  'ORIG_HEAD',
  'SQUASH_MSG',
  'rebase-merge',
  'rebase-apply',
  'sequencer'
];
async function stat(path: string) {
  try {
    return await lstat(path);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
    throw error;
  }
}

/** Git owns continuation/rollback; this boundary reviews scope and refuses executable metadata. */
export class ProjectGitOperation {
  constructor(private readonly port: ProjectGitIndexPort) {
    this.port = {
      ...port,
      run: (args, index, author) => port.run(['--no-replace-objects', ...args], index, author)
    };
  }
  private async command(args: string[]) {
    await this.port.validate();
    const result = await this.port.run(args);
    await this.port.validate();
    if (result.exitCode !== 0) throw unavailable('无法核对 Git 操作状态，请检查仓库。');
    return result.text;
  }
  private async metadata() {
    const values = new Map<string, string>();
    let count = 0,
      total = 0;
    const read = async (name: string, depth: number) => {
      if (++count > 1000 || depth > 3) throw unavailable('Git 操作状态超出读取限制。');
      const path = join(this.port.gitDir, name);
      const info = await stat(path);
      if (!info) return;
      if (info.isSymbolicLink()) throw unavailable('Git 操作状态包含链接，无法核验。');
      if (info.isDirectory()) {
        values.set(name, 'directory');
        for (const child of (await readdir(path)).sort()) await read(`${name}/${child}`, depth + 1);
      } else {
        const value = await readGitBytes(path, 1024 * 1024);
        if (!value) throw stale();
        total += value.length;
        if (total > 8 * 1024 * 1024) throw unavailable('Git 操作状态超出读取限制。');
        const text = value.toString('utf8');
        if (text.includes('\ufffd') || text.includes('\0'))
          throw unavailable('Git 操作状态不是有效文本，无法核验。');
        values.set(name, text);
      }
    };
    for (const name of roots) await read(name, 0);
    return values;
  }
  private async pathScope(paths: Set<string>, target?: string, commits: string[] = []) {
    const addRaw = (raw: string) => {
      const fields = raw.split('\0');
      if (fields.pop() !== '' && raw) throw unavailable('Git 文件范围不完整。');
      for (let i = 0; i < fields.length; i += 2) {
        const header = fields[i]!,
          path = fields[i + 1];
        if (!path || !header.startsWith(':')) throw unavailable('Git 文件范围不可解析。');
        if (/\b(?:120000|160000)\b/.test(header))
          throw unavailable('操作涉及符号链接或子模块，请使用已配置的 Git 工具处理。');
        paths.add(path);
      }
    };
    if (target)
      addRaw(
        await this.command([
          'diff',
          '--raw',
          '-z',
          '--no-abbrev',
          '--no-renames',
          '--no-ext-diff',
          'HEAD',
          target,
          '--'
        ])
      );
    for (const oid of commits)
      addRaw(
        await this.command([
          'diff-tree',
          '--no-commit-id',
          '--root',
          '-r',
          '--raw',
          '-z',
          '--no-abbrev',
          '--no-renames',
          '--no-ext-diff',
          oid
        ])
      );
    if (paths.size > 500)
      throw unavailable('操作涉及超过 500 个文件，请使用已配置的 Git 工具处理。');
    for (const path of paths) {
      if (!allowedCodePath(path)) throw unavailable('操作涉及当前不可访问的项目文件。');
      let current = this.port.root;
      const parts = path.split('/');
      for (let index = 0; index < parts.length; index++) {
        current = join(current, parts[index]!);
        const info = await stat(current);
        if (!info) break;
        if (info.isSymbolicLink() || (info.isFile() && info.nlink !== 1))
          throw unavailable('操作涉及链接文件，无法安全更新。');
        if (index < parts.length - 1 && !info.isDirectory())
          throw unavailable('操作路径被已有文件占用。');
        if (index === parts.length - 1) {
          if (!info.isFile()) throw unavailable('操作路径包含不支持的目录替换或文件类型。');
          const tracked = await this.port.run(['ls-files', '--error-unmatch', '--', path]);
          if (tracked.exitCode !== 0)
            throw unavailable('操作会影响未跟踪或被忽略的文件，请先移动或保存这些文件。');
        }
      }
    }
  }
  private async capture(prospectiveTarget?: string) {
    await this.port.validate();
    const index = new ProjectGitIndex(this.port);
    const before = await index.operationState();
    const files = await this.metadata();
    const rebase = files.has('rebase-merge')
      ? 'rebase-merge'
      : files.has('rebase-apply')
        ? 'rebase-apply'
        : null;
    const kind: ProjectGitOperationKind | null = rebase
      ? 'rebase'
      : files.has('MERGE_HEAD')
        ? 'merge'
        : files.has('CHERRY_PICK_HEAD')
          ? 'cherry-pick'
          : files.has('REVERT_HEAD')
            ? 'revert'
            : files.has('sequencer')
              ? 'sequencer'
              : null;
    const defaults = (await this.port.commitDefaults?.()) ?? {};
    const rawConfig = await this.command([
      'config',
      '--local',
      '--no-includes',
      '--null',
      '--list'
    ]);
    const config = { ...defaults };
    for (const record of rawConfig.split('\0').filter(Boolean)) {
      const at = record.indexOf('\n');
      config[record.slice(0, at)] = record.slice(at + 1);
    }
    const symbolic = await this.port.run(['symbolic-ref', '-q', 'HEAD']);
    const branchRef = rebase ? files.get(`${rebase}/head-name`)?.trim() : symbolic.text.trim();
    const branch = branchRef?.startsWith('refs/heads/') ? branchRef.slice(11) : null;
    const readBranch = () =>
      branch
        ? this.port.run(['show-ref', '--verify', '--hash', branchRef!])
        : Promise.resolve(null);
    const branchState = await readBranch();
    const changedPaths = [
      ...new Set(
        before.changes
          .filter((entry) => !entry.untracked)
          .flatMap((entry) =>
            entry.originalPath ? [entry.path, entry.originalPath] : [entry.path]
          )
      )
    ];
    const conflicts = before.changes.filter((entry) => entry.conflicted).map((entry) => entry.path);
    const stagedPaths = before.changes
      .filter((entry) => entry.staged && !entry.conflicted)
      .map((entry) => entry.path);
    let continueUnavailable: string | undefined;
    let abortUnavailable: string | undefined;
    const blocked = (reason: string) => {
      continueUnavailable = abortUnavailable = reason;
    };
    const target =
      prospectiveTarget ??
      (rebase
        ? files.get(`${rebase}/orig-head`)
        : (files.get('sequencer/head') ?? before.head)
      )?.trim();
    const commits: string[] = [];
    const affectedPaths = new Set(changedPaths);
    if (kind || prospectiveTarget) {
      if (prospectiveTarget) {
        if (kind) blocked('请先完成或取消当前 Git 操作。');
        if (!branch || !before.head) blocked('请先切换到已有提交的本地分支。');
        if (changedPaths.length) blocked('请先提交或处理已有的工作文件与暂存修改。');
        if (Object.keys(config).some((key) => /^branch\..*\.mergeoptions$/.test(key)))
          blocked('分支配置了额外合并参数，请使用已配置的 Git 工具处理。');
        if (config['extensions.refstorage'] && config['extensions.refstorage'] !== 'files')
          blocked('当前合入尚不支持此引用存储格式。');
        if (
          config['merge.verifysignatures'] &&
          !/^(false|no|off|0)$/i.test(config['merge.verifysignatures'])
        )
          blocked('仓库要求核验提交签名，请使用已配置的 Git 工具处理。');
      }
      if (rebase && branchState?.exitCode !== 0)
        blocked('操作所属分支已不存在，无法核验，请使用已配置的 Git 工具处理。');
      if (conflicts.length) continueUnavailable = '请先解决并暂存所有冲突文件。';
      if (kind === 'rebase' && before.changes.some((entry) => entry.unstaged && !entry.conflicted))
        continueUnavailable = '请先暂存或处理未暂存的文件修改。';
      if (kind === 'sequencer' || rebase === 'rebase-apply')
        blocked('此 Git 操作类型尚未接入，请使用已配置的 Git 工具继续或取消。');
      if (!target || !/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(target))
        abortUnavailable = '无法核验操作开始前的提交，不能在此取消。';
      if (
        [...files.keys()].some((name) => name.endsWith('/autostash') || name === 'MERGE_AUTOSTASH')
      )
        blocked('操作包含自动保存的工作进度，请使用已配置的 Git 工具处理。');
      if (
        Object.entries(config).some(([key]) =>
          /^(?:filter\.|include\.|includeif\.|extensions\.partialclone|remote\..*\.promisor|merge\..*\.driver)/i.test(
            key
          )
        )
      )
        blocked('仓库包含外部配置、自动取回或自定义执行程序，当前面板不能代为执行。');
      const hookPath = config['core.hookspath'];
      const hooksDisabled = hookPath === '/dev/null' || hookPath?.toUpperCase() === 'NUL';
      if (hookPath && !hooksDisabled)
        blocked('仓库使用自定义 Git 钩子，请使用已配置的 Git 工具处理。');
      if (!hooksDisabled) {
        const hooks = join(this.port.commonDir ?? this.port.gitDir, 'hooks');
        const directory = await stat(hooks);
        if (directory && (!directory.isDirectory() || directory.isSymbolicLink()))
          blocked('Git 钩子目录不可核验。');
        else if (directory)
          for (const name of [
            'pre-merge-commit',
            'pre-commit',
            'prepare-commit-msg',
            'commit-msg',
            'post-commit',
            'reference-transaction',
            'post-checkout',
            'post-merge',
            'post-rewrite',
            'pre-rebase',
            'applypatch-msg',
            'pre-applypatch',
            'post-applypatch'
          ]) {
            if (await stat(join(hooks, name)))
              blocked('仓库配置了操作钩子，请使用已配置的 Git 工具处理。');
          }
      }
      if (
        (config['commit.gpgsign'] !== undefined &&
          !/^(false|no|off|0)$/i.test(config['commit.gpgsign']!.trim())) ||
        files.get('rebase-merge/gpg_sign_opt')?.trim()
      )
        continueUnavailable = '操作要求签名，当前面板尚未接入签名能力。';
      if (rebase) {
        if (
          files.get(`${rebase}/strategy`)?.trim() &&
          files.get(`${rebase}/strategy`)?.trim() !== 'ort'
        )
          continueUnavailable = '操作使用自定义合并策略，请使用已配置的 Git 工具继续。';
        if (
          files.get(`${rebase}/strategy_opts`)?.trim() ||
          files.get(`${rebase}/update-refs`)?.trim()
        )
          continueUnavailable = '操作包含额外策略或多分支更新，请使用已配置的 Git 工具继续。';
        for (const line of (files.get(`${rebase}/git-rebase-todo`) ?? '').split('\n')) {
          const trimmed = line.trim();
          if (!trimmed || trimmed.startsWith('#')) continue;
          const [action, oid] = trimmed.split(/\s+/);
          if (['break', 'b', 'noop'].includes(action!)) continue;
          if (
            !['pick', 'p', 'edit', 'e', 'drop', 'd'].includes(action!) ||
            !oid ||
            !/^[a-f0-9]{4,64}$/.test(oid)
          ) {
            continueUnavailable = '变基包含脚本执行或交互式改写，请使用已配置的 Git 工具继续。';
            break;
          }
          if (!['drop', 'd'].includes(action!)) commits.push(oid);
          if (commits.length > 100) {
            continueUnavailable = '剩余变基步骤超过 100，请使用已配置的 Git 工具继续。';
            break;
          }
        }
      }
      if (files.has('sequencer'))
        continueUnavailable = '批量拣选／还原的继续执行尚未接入，请使用已配置的 Git 工具继续。';
      const paths = new Set(changedPaths);
      if (before.unsafePaths.some((path) => paths.has(path)))
        blocked('操作范围包含无法核验的文件，请检查访问权限、类型或大小。');
      try {
        if (!abortUnavailable) await this.pathScope(affectedPaths, target);
      } catch (error) {
        if (!(error instanceof ProjectError)) throw error;
        abortUnavailable = error.message;
      }
      try {
        if (!continueUnavailable) await this.pathScope(affectedPaths, prospectiveTarget, commits);
      } catch (error) {
        if (!(error instanceof ProjectError)) throw error;
        continueUnavailable = error.message;
      }
    }
    const stateAfter = await index.operationState();
    if (
      stateAfter.revision !== before.revision ||
      digest([...(await this.metadata())]) !== digest([...files])
    )
      throw stale();
    if (digest(await readBranch()) !== digest(branchState)) throw stale();
    await this.port.validate();
    const count = (key: string) => {
      const value = Number(files.get(key)?.trim());
      return Number.isSafeInteger(value) && value > 0 ? value : undefined;
    };
    const step = rebase ? count(`${rebase}/msgnum`) : undefined;
    const total = rebase ? count(`${rebase}/end`) : undefined;
    const review: ProjectGitOperationReview = {
      revision: digest([
        this.port.identity,
        prospectiveTarget,
        before.revision,
        [...files],
        rawConfig,
        defaults,
        branch,
        branchState,
        continueUnavailable,
        abortUnavailable
      ]),
      kind,
      branch,
      conflicts,
      changedPaths,
      affectedPaths: [...affectedPaths].sort(),
      stagedPaths,
      message: (files.get(rebase ? `${rebase}/message` : 'MERGE_MSG') ?? '').slice(0, 20_000),
      author: { name: config['user.name'] ?? '', email: config['user.email'] ?? '' },
      ...(step ? { step } : {}),
      ...(total ? { total } : {}),
      ...(continueUnavailable ? { continueUnavailable } : {}),
      ...(abortUnavailable ? { abortUnavailable } : {})
    };
    return review;
  }
  async prepareMerge(target: string) {
    if (!/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(target))
      throw unavailable('合入目标不是有效提交。');
    return this.capture(target);
  }
  async review() {
    return this.capture();
  }
  async act(value: ProjectGitOperationAction): Promise<ProjectGitOperationResult> {
    const input = projectGitOperationActionSchema.parse(value);
    const before = await this.capture();
    if (!before.kind || before.revision !== input.expectedRevision)
      throw new ProjectGitPreconditionError(revisionConflictMessage);
    const reason =
      input.action === 'continue' ? before.continueUnavailable : before.abortUnavailable;
    if (reason) throw new ProjectGitPreconditionError(reason);
    if (before.kind === 'sequencer') throw unavailable('当前操作不能在此执行。');
    // Recheck the complete observed state immediately before handing control to Git's locks.
    if ((await this.capture()).revision !== before.revision) throw stale();
    const command = [before.kind, input.action === 'continue' ? '--continue' : '--abort'];
    let ok = false;
    try {
      const result = await this.port.run(
        command,
        undefined,
        input.action === 'continue'
          ? {
              ...input.author,
              preserveAuthor: before.kind === 'rebase' || before.kind === 'cherry-pick'
            }
          : undefined
      );
      ok = result.exitCode === 0;
    } catch {
      // A timed-out Git command may have advanced some steps. Preserve sync-back and inspect it.
      await this.port.validate();
    }
    try {
      const review = await this.capture();
      return {
        state: review.kind ? 'paused' : ok ? 'complete' : 'unknown',
        review,
        notice:
          !review.kind && ok
            ? input.action === 'abort'
              ? '已取消当前 Git 操作。'
              : '当前 Git 操作已完成。'
            : !review.kind
              ? 'Git 已不再报告进行中的操作，但执行结果未确认，请检查提交历史与文件状态。'
              : review.conflicts.length
                ? '操作停在新的冲突处，请继续处理待解决文件。'
                : '操作尚未完成，请核对当前状态后继续。'
      };
    } catch {
      await this.port.validate();
      return {
        state: 'unknown',
        notice: 'Git 操作后的状态尚未确认，请重新读取。部分步骤可能已经执行。'
      };
    }
  }
}
