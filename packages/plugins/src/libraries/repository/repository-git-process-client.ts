import { fork } from 'node:child_process';
import { ProjectError, type ProjectGitCommandResult } from '@keeco/session';
import { repositoryWorkerEnvironment } from './repository-git-process-protocol.js';

/** Private IPC process owns the whole Git process group, including transport helpers. */
export interface RepositoryGitCommand {
  args: string[];
  cwd: string;
  env: NodeJS.ProcessEnv;
  signal: AbortSignal;
  timeoutMs: number;
}
/** Trusted runtime port; never populated from a tool or HTTP request. */
export interface RepositoryGitRuntime {
  temporaryDirectory(): Promise<string>;
  run(input: RepositoryGitCommand): Promise<ProjectGitCommandResult>;
}
export async function runRepositoryGit(
  input: RepositoryGitCommand
): Promise<ProjectGitCommandResult> {
  input.signal.throwIfAborted();
  return new Promise((resolve, reject) => {
    const child = fork(
      new URL('./repository-clone-process.js', import.meta.url),
      ['--keeco-git-worker'],
      {
        env: repositoryWorkerEnvironment(input.env),
        execArgv: [],
        windowsHide: true,
        stdio: ['ignore', 'ignore', 'ignore', 'ipc']
      }
    );
    let result:
      { code?: number | null; stdout?: string; overflow?: boolean; timedOut?: boolean } | undefined;
    const abort = () => {
      if (child.connected) child.send({ cancel: true }, () => {});
    };
    input.signal.addEventListener('abort', abort, { once: true });
    child.once('spawn', () => {
      if (input.signal.aborted) abort();
      else
        child.send(
          {
            argv: input.args,
            cwd: input.cwd,
            env: input.env,
            capture: true,
            timeoutMs: input.timeoutMs
          },
          () => {}
        );
    });
    child.on('message', (message: unknown) => {
      if (message && typeof message === 'object' && 'type' in message && message.type === 'result')
        result = message as typeof result;
    });
    child.once('error', () => {
      input.signal.removeEventListener('abort', abort);
      reject(new ProjectError('project_unavailable', '无法启动 Git，请检查安装状态。'));
    });
    child.once('close', () => {
      input.signal.removeEventListener('abort', abort);
      if (input.signal.aborted)
        reject(
          new ProjectError('project_unavailable', 'Git 执行已停止；请重新核验项目与远端状态。')
        );
      else if (result?.timedOut)
        reject(new ProjectError('project_unavailable', 'Git 执行超时；请重新核验项目与远端状态。'));
      else if (
        result?.overflow ||
        typeof result?.code !== 'number' ||
        typeof result.stdout !== 'string'
      )
        reject(new ProjectError('project_unavailable', 'Git 未返回完整执行结果。'));
      else resolve({ exitCode: result.code, text: result.stdout });
    });
  });
}
