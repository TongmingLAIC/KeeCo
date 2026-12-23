import { createHash } from 'node:crypto';
import { lstat, mkdir, open, rm, type FileHandle } from 'node:fs/promises';
import { join } from 'node:path';
import {
  projectGitBranchChangeSchema,
  type ProjectGitBranchChange,
  type ProjectGitBranchResult,
  type ProjectGitBranchesReview
} from '@keeco/contracts';
import { ProjectError, ProjectGitPreconditionError } from './project-errors.js';
import { ProjectGitIndex, type ProjectGitIndexPort } from './project-git-index.js';
import { allowedCodePath } from './project-code-path.js';

const conflict = (message: string) => new ProjectError('project_conflict', message);
const revisionConflictMessage = '分支或暂存区已变化，请刷新分支后重试。';
const stale = () => conflict(revisionConflictMessage);
const missing = (error: unknown) => (error as NodeJS.ErrnoException).code === 'ENOENT';
async function stat(path: string) {
  try {
    return await lstat(path);
  } catch (error) {
    if (missing(error)) return null;
    throw error;
  }
}

/** Uses Git's checkout transaction; never resets, stashes, forces or runs repository hooks. */
export class ProjectGitBranches {
  constructor(private readonly port: ProjectGitIndexPort) {}
  private async command(args: string[]) {
    await this.port.validate();
    const result = await this.port.run(args);
    await this.port.validate();
    if (result.exitCode !== 0) throw conflict('无法读取 Git 分支，请检查仓库状态。');
    return result.text;
  }
  async review(): Promise<ProjectGitBranchesReview> {
    const index = await new ProjectGitIndex(this.port).branchState();
    const symbolic = await this.port.run(['symbolic-ref', '-q', 'HEAD']);
    const ref = symbolic.exitCode === 0 ? symbolic.text.trim() : '';
    const current = ref.startsWith('refs/heads/') ? ref.slice(11) : null;
    const raw = await this.command([
      'for-each-ref',
      '--count=501',
      '--sort=-committerdate',
      '--format=%(refname)%00%(objectname)%00%(worktreepath)%00',
      'refs/heads/'
    ]);
    const fields = raw.split('\0');
    const branches: ProjectGitBranchesReview['branches'] = [];
    for (let i = 0; i + 2 < fields.length; i += 3) {
      const name = fields[i]!.replace(/^\n/, '').slice('refs/heads/'.length);
      branches.push({
        name,
        commit: fields[i + 1]!,
        checkedOutElsewhere: !!fields[i + 2] && name !== current
      });
    }
    if (current && !index.head)
      branches.unshift({ name: current, commit: null, checkedOutElsewhere: false });
    const configuration = await this.command([
      'config',
      '--local',
      '--no-includes',
      '--null',
      '--list'
    ]);
    const config = { ...(await this.port.commitDefaults?.()) };
    for (const record of configuration.split('\0').filter(Boolean)) {
      const at = record.indexOf('\n');
      config[record.slice(0, at)] = record.slice(at + 1);
    }
    let unavailableReason: string | undefined;
    if (index.conflicted) unavailableReason = '请先解决合并冲突。';
    for (const name of [
      'MERGE_HEAD',
      'CHERRY_PICK_HEAD',
      'REVERT_HEAD',
      'rebase-merge',
      'rebase-apply',
      'sequencer'
    ])
      if (await stat(join(this.port.gitDir, name)))
        unavailableReason = '请先结束当前的合并、变基或拣选操作。';
    if (config['extensions.refstorage'] && config['extensions.refstorage'] !== 'files')
      unavailableReason = '当前分支操作尚不支持此仓库的引用存储格式。';
    const hookPath = config['core.hookspath'];
    const disabled = hookPath === '/dev/null' || hookPath?.toUpperCase() === 'NUL';
    if (hookPath && !disabled)
      unavailableReason = '仓库配置了自定义 Git 钩子，请使用已配置的 Git 工具切换分支。';
    if (!disabled) {
      const hooks = join(this.port.commonDir ?? this.port.gitDir, 'hooks');
      const directory = await stat(hooks);
      if (directory && (!directory.isDirectory() || directory.isSymbolicLink()))
        unavailableReason = 'Git 钩子目录不可验证。';
      else if (directory)
        for (const name of ['post-checkout', 'reference-transaction'])
          if (await stat(join(hooks, name)))
            unavailableReason = '仓库配置了分支钩子，请使用已配置的 Git 工具切换分支。';
    }
    const latest = await new ProjectGitIndex(this.port).branchState();
    if (latest.revision !== index.revision) throw stale();
    return {
      revision: createHash('sha256')
        .update(JSON.stringify([index, ref, raw, config, unavailableReason]))
        .digest('hex'),
      current,
      head: index.head,
      branches: branches.slice(0, 500),
      truncated: branches.length > 500,
      ...(unavailableReason ? { unavailableReason } : {})
    };
  }

  private async lockRef(name: string): Promise<{ file: FileHandle; path: string }> {
    let directory = this.port.commonDir ?? this.port.gitDir;
    const parts = ['refs', 'heads', ...name.split('/')];
    for (const part of parts.slice(0, -1)) {
      directory = join(directory, part);
      try {
        await mkdir(directory);
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
      }
      const info = await lstat(directory);
      if (!info.isDirectory() || info.isSymbolicLink())
        throw conflict('Git 分支引用目录不可验证。');
    }
    const path = join(directory, parts.at(-1)! + '.lock');
    try {
      return { file: await open(path, 'wx', 0o600), path };
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'EEXIST')
        throw conflict('其他 Git 操作正在更新分支，请稍后刷新。');
      throw error;
    }
  }

  private async checkPaths(source: string | null, target: string | null) {
    if (source === target || !target) return;
    // An unborn branch can have a staged tree; Git still owns whether it can be carried forward.
    const raw = source
      ? await this.command([
          'diff',
          '--raw',
          '-z',
          '--no-abbrev',
          '--no-renames',
          source,
          target,
          '--'
        ])
      : await this.command(['ls-tree', '-r', '-z', target]);
    const fields = source
      ? raw.split('\0')
      : raw
          .split('\0')
          .filter(Boolean)
          .flatMap((record) => {
            const at = record.indexOf('\t');
            return [`:000000 ${record.slice(0, 6)} 0 0 A`, record.slice(at + 1)];
          });
    const paths = new Set<string>();
    for (let i = 0; i + 1 < fields.length; i += 2) {
      const header = fields[i]!,
        path = fields[i + 1]!;
      if (
        !allowedCodePath(path) ||
        /^(?:120000|160000)$/.test(header.split(' ')[1] ?? '') ||
        /^:(?:120000|160000) /.test(header)
      )
        throw conflict('分支切换涉及受保护文件、符号链接或子模块，请使用已配置的 Git 工具处理。');
      paths.add(path);
    }
    if (paths.size > 500)
      throw conflict('本次切换涉及超过 500 个文件，请使用已配置的 Git 工具处理。');
    for (const path of paths) {
      let current = this.port.root;
      const parts = path.split('/');
      for (let i = 0; i < parts.length; i++) {
        current = join(current, parts[i]!);
        const info = await stat(current);
        if (!info) break;
        if (info.isSymbolicLink() || (info.isFile() && info.nlink !== 1))
          throw conflict('分支切换涉及链接文件，无法安全更新。');
        if (!info.isDirectory() && !info.isFile())
          throw conflict('分支切换涉及当前不支持的文件类型。');
        if (info.isFile() && i < parts.length - 1) {
          if (!paths.has(parts.slice(0, i + 1).join('/')))
            throw conflict('分支路径被已有文件占用。');
          break;
        }
      }
    }
  }

  async change(value: ProjectGitBranchChange): Promise<ProjectGitBranchResult> {
    const input = projectGitBranchChangeSchema.parse(value);
    if ((await this.port.run(['check-ref-format', '--branch', input.name])).exitCode !== 0)
      throw conflict('分支名称无效，请使用有效的 Git 分支名称。');
    const before = await this.review();
    if (before.revision !== input.expectedRevision)
      throw new ProjectGitPreconditionError(revisionConflictMessage);
    if (before.unavailableReason) throw conflict(before.unavailableReason);
    if (input.action === 'switch' && input.name === before.current)
      return { branch: input.name, head: before.head };
    const target = before.branches.find((branch) => branch.name === input.name);
    if (input.action === 'switch' && (!target?.commit || target.checkedOutElsewhere))
      throw conflict(
        target?.checkedOutElsewhere
          ? '此分支正在其他工作树中使用。'
          : '分支不存在，请刷新分支列表。'
      );
    if (input.action === 'create' && target) throw conflict('同名分支已经存在。');
    const locks: { file: FileHandle; path: string }[] = [];
    try {
      // Lock existing references so the reviewed target cannot advance while checkout resolves it.
      // Git retains ownership of HEAD/index locks and the actual working-tree transaction.
      const names = new Set([
        ...(before.current ? [before.current] : []),
        ...(input.action === 'switch' ? [input.name] : [])
      ]);
      for (const name of [...names].sort()) locks.push(await this.lockRef(name));
      if ((await this.review()).revision !== before.revision) throw stale();
      await this.checkPaths(before.head, input.action === 'switch' ? target!.commit : before.head);
      if ((await this.review()).revision !== before.revision) throw stale();
      const args = ['switch', '--no-guess', '--no-overwrite-ignore', '--no-recurse-submodules'];
      if (input.action === 'create')
        args.push('--no-track', '-c', input.name, ...(before.head ? [before.head] : []));
      else args.push('--', input.name);
      const result = await this.port.run(args);
      if (result.exitCode !== 0) {
        const detail = result.stderr ?? '';
        if (/would be overwritten|would be lost|not uptodate/i.test(detail))
          throw conflict(
            '切换会覆盖已有文件或未提交修改。请先保存并提交相关修改，或使用 Git 工具暂存工作进度后再切换。'
          );
        if (/already checked out|already used by worktree/i.test(detail))
          throw conflict('此分支正在其他工作树中使用。');
        throw conflict('分支切换未完成，请刷新并检查未提交修改、文件占用和 Git 锁。');
      }
      await this.port.validate();
      const actual = await this.port.run(['symbolic-ref', '-q', 'HEAD']);
      const head = await this.port.run(['rev-parse', '--verify', 'HEAD']);
      if (
        actual.text.trim() !== `refs/heads/${input.name}` ||
        (head.exitCode === 0 ? head.text.trim() : null) !==
          (input.action === 'switch' ? target!.commit : before.head)
      )
        throw conflict('切换后分支又发生了变化，请刷新检查实际分支和文件。');
      return { branch: input.name, head: head.exitCode === 0 ? head.text.trim() : null };
    } finally {
      for (const { file, path } of locks.reverse()) {
        const owned = await file.stat();
        await file.close();
        const current = await stat(path);
        if (current?.dev === owned.dev && current.ino === owned.ino) await rm(path);
      }
    }
  }
}
