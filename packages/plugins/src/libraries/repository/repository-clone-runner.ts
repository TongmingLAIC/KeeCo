import { fork, execFile } from 'node:child_process';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import type { RemoteRepositoryView, RepositoryCloneView } from '@keeco/contracts';
import { ProjectError } from '@keeco/session';
import { prepareRepositoryCloneTransport } from './repository-clone-transport.js';
import { repositoryWorkerEnvironment } from './repository-git-process-protocol.js';

export interface RepositoryCloneRunner {
  run(input: {
    repository: RemoteRepositoryView;
    destination: string;
    login: string;
    token: string;
    signal: AbortSignal;
    validate(): Promise<void>;
    progress(phase: RepositoryCloneView['phase'], percent: number | null): void;
  }): Promise<void>;
}
/** Fixed HTTPS Git transport. No shell, helpers, redirects, submodules or user Git configuration. */
export class NativeRepositoryCloneRunner implements RepositoryCloneRunner {
  async run(input: Parameters<RepositoryCloneRunner['run']>[0]) {
    input.signal.throwIfAborted();
    await input.validate();
    const control = await mkdtemp(join(tmpdir(), 'keeco-git-transfer-'));
    try {
      const { remote, flags, env, downloadEnv } = await prepareRepositoryCloneTransport({
        ...input,
        control
      });
      const capabilities = await promisify(execFile)('git', ['help', '--config'], {
        env,
        timeout: 5000,
        maxBuffer: 2 * 1024 * 1024,
        signal: input.signal
      }).catch(() => null);
      if (!capabilities?.stdout.includes('http.curloptResolve'))
        throw new ProjectError(
          'project_unavailable',
          '当前 Git 不支持所需网络配置，请更新 Git 后重试。'
        );
      const run = async (args: string[], authenticated = false) => {
        await input.validate();
        input.signal.throwIfAborted();
        await new Promise<void>((resolve, reject) => {
          const child = fork(
            new URL('./repository-clone-process.js', import.meta.url),
            ['--keeco-git-worker'],
            {
              env: repositoryWorkerEnvironment(env),
              execArgv: [],
              windowsHide: true,
              stdio: ['ignore', 'ignore', 'ignore', 'ipc']
            }
          );
          let result:
            | {
                code?: number | null;
                authenticationFailed?: boolean;
                diskFull?: boolean;
                spawnFailed?: boolean;
                timedOut?: boolean;
              }
            | undefined;
          const abort = () => {
            if (child.connected) child.send({ cancel: true }, () => {});
          };
          input.signal.addEventListener('abort', abort, { once: true });
          child.once('spawn', () => {
            if (input.signal.aborted) abort();
            else
              child.send(
                {
                  argv: [...flags, ...args],
                  cwd: input.destination,
                  env: authenticated ? downloadEnv : env,
                  timeoutMs: 600_000
                },
                () => {}
              );
          });
          child.on('message', (message: unknown) => {
            const value = message as {
              type?: string;
              phase?: RepositoryCloneView['phase'];
              percent?: number;
            };
            if (value.type === 'result') result = message as typeof result;
            if (value.type === 'progress' && value.phase && typeof value.percent === 'number')
              input.progress(value.phase, value.percent);
          });
          const cleanup = () => input.signal.removeEventListener('abort', abort);
          child.once('error', () => {
            cleanup();
            reject(new ProjectError('project_unavailable', '无法启动 Git，请检查安装状态。'));
          });
          child.once('close', () => {
            cleanup();
            if (input.signal.aborted)
              reject(
                new ProjectError('project_unavailable', '克隆已停止，已下载内容保留在目标文件夹。')
              );
            else if (result?.timedOut)
              reject(
                new ProjectError(
                  'project_unavailable',
                  'Git 克隆超时，已下载内容保留在目标文件夹。'
                )
              );
            else if (result?.code !== 0 || result.spawnFailed)
              reject(
                new ProjectError(
                  'project_unavailable',
                  result?.authenticationFailed
                    ? '仓库认证失败，请检查令牌的仓库读取权限及组织授权。'
                    : result?.diskFull
                      ? '磁盘空间不足，已下载内容保留在目标文件夹。'
                      : 'Git 克隆未完成，请检查网络和仓库访问权限；已有内容保留。'
                )
              );
            else resolve();
          });
        });
        await input.validate();
      };
      input.progress('receiving', null);
      await run(['clone', '--no-checkout', '--progress', '--template=', '--', remote, '.'], true);
      input.progress('checkout', null);
      // An empty repository has no HEAD to check out and is still a valid new project.
      const head = await promisify(execFile)('git', [...flags, 'rev-parse', '--verify', 'HEAD'], {
        cwd: input.destination,
        env,
        timeout: 5000,
        signal: input.signal
      }).catch((error: unknown) => {
        if ((error as { code?: unknown }).code === 128) return null;
        throw new ProjectError('project_unavailable', '无法核验克隆后的仓库。');
      });
      if (head) await run(['checkout', '--progress', '--no-recurse-submodules', 'HEAD', '--', '.']);
      else {
        const refs = await promisify(execFile)(
          'git',
          [...flags, 'for-each-ref', '--count=1', '--format=%(refname)'],
          { cwd: input.destination, env, timeout: 5000, signal: input.signal }
        ).catch(() => {
          throw new ProjectError('project_unavailable', '无法核验克隆后的仓库。');
        });
        if (refs.stdout.trim())
          throw new ProjectError(
            'project_unavailable',
            '仓库包含分支或标签，但默认分支不可用。已下载内容保留，请检查远端默认分支。'
          );
      }
      await input.validate();
    } finally {
      await rm(control, { recursive: true, force: true });
    }
  }
}
