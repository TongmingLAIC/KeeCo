import { currentHostPlatform } from '@keeco/connections';
import { constants } from 'node:fs';
import {
  copyFile,
  lstat,
  mkdir,
  readdir,
  readlink,
  realpath,
  rm,
  stat,
  symlink,
  writeFile
} from 'node:fs/promises';
import { basename, dirname, join, relative, resolve } from 'node:path';
import {
  prepareRepositoryCloneTransport,
  type RepositoryCloneRunner,
  type RepositoryGitCommand,
  type RepositoryGitRuntime
} from '@keeco/plugins/composition/libraries/repository/index';
import { ProjectError } from '@keeco/session/portable';
import { type ProjectGitCommandResult } from '@keeco/session';
import { ContainerRepositoryGitRuntime } from './repository-git-runtime.js';
import { currentHostPlatform } from '@keeco/connections';

type Input = Parameters<RepositoryCloneRunner['run']>[0];
const targetChanged = () =>
  new ProjectError('project_conflict', '目标目录已出现其他内容，请核对后继续；下载结果已保留。');

/** Exclusive creation avoids a check-then-rename overwriting a concurrent file.
 * Keep the complete staged copy until every entry has been published. */
export async function copyExclusive(
  source: string,
  target: string,
  root: string,
  signal: AbortSignal,
  host: string = currentHostPlatform()
): Promise<void> {
  signal.throwIfAborted();
  const info = await lstat(source);
  try {
    if (info.isSymbolicLink()) await publishLink(source, target, root, host);
    else if (info.isDirectory()) {
      await mkdir(target, { mode: info.mode & 0o777 });
      for (const name of await readdir(source))
        await copyExclusive(join(source, name), join(target, name), root, signal, host);
    } else if (info.isFile()) {
      await copyFile(source, target, constants.COPYFILE_EXCL | constants.COPYFILE_FICLONE);
    } else throw new ProjectError('project_unavailable', '克隆目录包含不支持的文件类型。');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'EEXIST') throw targetChanged();
    throw error;
  }
}

/**
 * Windows hosts without the symlink privilege still get a usable workspace:
 * directory links become junctions (no privilege), file links fall back to the
 * dereferenced copy, and a link that cannot be materialized keeps the
 * git-on-Windows plain-text representation instead of failing preparation.
 */
async function publishLink(
  source: string,
  target: string,
  root: string,
  host: string
): Promise<void> {
  const link = await readlink(source);
  if (host !== 'win32') {
    await symlink(link, target);
    return;
  }
  const resolved = resolve(dirname(source), link);
  const escapes = relative(root, resolved).startsWith('..');
  const resolvedStat = await stat(resolved).catch(() => null);
  if (resolvedStat?.isDirectory()) {
    if (escapes)
      throw new ProjectError(
        'project_unavailable',
        `仓库包含指向目录外的链接 ${link}，无法在无符号链接权限的本机发布；请修正该链接或开启 Windows 开发者模式后重试。`
      );
    await symlink(resolved, target, 'junction');
    return;
  }
  try {
    await symlink(link, target, 'file');
  } catch (error) {
    if (!['EPERM', 'EACCES', 'ENOSYS'].includes((error as NodeJS.ErrnoException).code ?? ''))
      throw error;
    if (!escapes && resolvedStat?.isFile()) {
      await copyFile(resolved, target, constants.COPYFILE_EXCL | constants.COPYFILE_FICLONE);
      return;
    }
    // Git without core.symlinks checks links out as plain files carrying the
    // stored target; the workspace keeps that representation and stays valid.
    await writeFile(target, link, { flag: 'wx' });
  }
}
export interface RepositoryCloneContainer extends Pick<RepositoryGitRuntime, 'temporaryDirectory'> {
  run(command: RepositoryGitCommand, network: 'bridge' | 'none'): Promise<ProjectGitCommandResult>;
}

/** Prepared private destinations only. The project owner publishes the result after this runner returns. */
export class ContainerRepositoryCloneRunner implements RepositoryCloneRunner {
  constructor(
    private readonly options: {
      image?: string;
      /** Trusted host seam; task input cannot replace the executor or its network policy. */
      runtime?: (destination: string) => Promise<RepositoryCloneContainer>;
    } = {}
  ) {}

  async run(input: Input) {
    input.signal.throwIfAborted();
    await input.validate();
    const destination = await realpath(input.destination);
    const identity = await lstat(destination);
    if (
      destination !== input.destination ||
      !identity.isDirectory() ||
      (await readdir(destination)).length
    )
      throw new ProjectError('project_conflict', '克隆目标必须是已准备的空文件夹。');
    const guard = async () => {
      input.signal.throwIfAborted();
      await input.validate();
      const current = await lstat(destination);
      if (
        (await realpath(destination)) !== destination ||
        !current.isDirectory() ||
        current.dev !== identity.dev ||
        current.ino !== identity.ino
      )
        throw new ProjectError('project_conflict', '克隆目标已变化，请重新核对。');
    };
    const runtime = this.options.runtime
      ? await this.options.runtime(destination)
      : await ContainerRepositoryGitRuntime.create({
          temporaryRoot: destination,
          objectDirectory: destination,
          maximumTimeoutMs: 600_000,
          ...(this.options.image ? { image: this.options.image } : {})
        });
    let control: string | undefined;
    let published = false;
    try {
      await guard();
      control = await runtime.temporaryDirectory();
      const staging = join(control, 'repository');
      const { remote, flags, env, downloadEnv } = await prepareRepositoryCloneTransport({
        ...input,
        control
      });
      const run = async (args: string[], download = false, timeoutMs = 30_000) => {
        await guard();
        const result = await runtime.run(
          {
            args: [...flags, ...args],
            cwd: control!,
            env: download ? downloadEnv : env,
            signal: input.signal,
            timeoutMs
          },
          download ? 'bridge' : 'none'
        );
        await guard();
        return result;
      };
      const supported = await run(['help', '--config']);
      if (supported.exitCode !== 0 || !supported.text.includes('http.curloptResolve'))
        throw new ProjectError('project_unavailable', '项目运行时 Git 不支持所需网络配置。');
      input.progress('receiving', null);
      const cloned = await run(
        ['clone', '--no-checkout', '--progress', '--template=', '--', remote, staging],
        true,
        600_000
      );
      if (cloned.exitCode !== 0)
        throw new ProjectError(
          'project_unavailable',
          '仓库下载未完成，请核对连接和网络；已有内容保留在目标目录。'
        );
      input.progress('checkout', null);
      const head = await run(['-C', staging, 'rev-parse', '--verify', 'HEAD']);
      if (head.exitCode === 0) {
        const checked = await run(
          ['-C', staging, 'checkout', '--progress', '--no-recurse-submodules', 'HEAD', '--', '.'],
          false,
          600_000
        );
        if (checked.exitCode !== 0)
          throw new ProjectError('project_unavailable', '仓库检出未完成；已有内容保留在目标目录。');
      } else if (head.exitCode === 128) {
        const refs = await run(['-C', staging, 'for-each-ref', '--count=1', '--format=%(refname)']);
        if (refs.exitCode !== 0 || refs.text.trim())
          throw new ProjectError(
            'project_unavailable',
            '远端默认分支不可用；已有内容保留在目标目录。'
          );
      } else throw new ProjectError('project_unavailable', '无法核验克隆后的仓库。');
      // Retain the canonical credential-free origin even when a trusted test
      // transport maps the download to a fixture repository.
      const origin = await run(['-C', staging, 'config', 'remote.origin.url', remote]);
      if (origin.exitCode !== 0)
        throw new ProjectError('project_unavailable', '无法保存仓库来源。');
      await guard();
      if (!(await lstat(join(staging, '.git'))).isDirectory())
        throw new ProjectError('project_unavailable', '克隆后的 Git 元数据不可用。');
      const stagingName = basename(control);
      if ((await readdir(destination)).some((entry) => entry !== stagingName))
        throw targetChanged();
      for (const name of await readdir(staging)) {
        await guard();
        await copyExclusive(join(staging, name), join(destination, name), staging, input.signal);
      }
      await guard();
      published = true;
    } catch (error) {
      if (input.signal.aborted)
        throw new ProjectError('project_unavailable', '克隆已停止，已有内容保留在目标目录。');
      if (error instanceof ProjectError) throw error;
      throw new ProjectError('project_unavailable', '克隆未完成，已有内容保留在目标目录。');
    } finally {
      // Never erase a partially downloaded repository after cancellation or
      // publication failure. Its durable job owner decides recovery/cleanup.
      if (published && control) await rm(control, { recursive: true, force: true });
    }
  }
}
