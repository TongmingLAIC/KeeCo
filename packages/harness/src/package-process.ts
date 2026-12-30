import { spawn } from 'node:child_process';

/** Bounded acquisition subprocess. Cancellation waits for owned pipes and kills the process group. */
export function runPackageProcess(
  command: string,
  args: readonly string[],
  options: {
    cwd: string;
    env?: NodeJS.ProcessEnv;
    signal?: AbortSignal;
    timeoutMs?: number;
    maxBytes?: number;
    /** Optional private diagnostic sink. Production acquisition never exposes remote stderr to callers. */
    onDiagnostic?: (bytes: Buffer) => void;
  }
): Promise<Buffer> {
  options.signal?.throwIfAborted();
  return new Promise((resolve, reject) => {
    const child = spawn(command, [...args], {
      cwd: options.cwd,
      env: options.env,
      detached: process.platform !== 'win32',
      stdio: ['ignore', 'pipe', 'pipe'],
      windowsHide: true
    });
    const output: Buffer[] = [];
    let size = 0;
    let failure: Error | undefined;
    let killing: ReturnType<typeof setTimeout> | undefined;
    const kill = (force: boolean) => {
      if (!child.pid) return;
      if (process.platform === 'win32') {
        const taskkill = spawn(
          'taskkill',
          ['/PID', String(child.pid), '/T', ...(force ? ['/F'] : [])],
          { stdio: 'ignore', windowsHide: true }
        );
        taskkill.on('error', () => child.kill());
      } else {
        try {
          process.kill(-child.pid, force ? 'SIGKILL' : 'SIGTERM');
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code !== 'ESRCH')
            child.kill(force ? 'SIGKILL' : 'SIGTERM');
        }
      }
    };
    const stop = (error: Error) => {
      if (failure) return;
      failure = error;
      kill(false);
      killing = setTimeout(() => kill(true), 500);
      killing.unref();
    };
    const canceled = () => stop(new Error('插件包获取已取消。', { cause: options.signal?.reason }));
    const timeout = setTimeout(
      () => stop(new Error('插件包获取超时。')),
      options.timeoutMs ?? 60_000
    );
    timeout.unref();
    options.signal?.addEventListener('abort', canceled, { once: true });
    // Recheck after listener installation so abort cannot fall between spawn and subscription.
    if (options.signal?.aborted) canceled();
    const consume = (bytes: Buffer, capture: boolean) => {
      size += bytes.length;
      if (size > (options.maxBytes ?? 64 * 1024 * 1024))
        stop(new Error('插件包子进程输出超出上限。'));
      else if (!failure) {
        if (capture) output.push(bytes);
        else options.onDiagnostic?.(bytes);
      }
    };
    child.stdout.on('data', (bytes: Buffer) => consume(bytes, true));
    child.stderr.on('data', (bytes: Buffer) => consume(bytes, false));
    child.on('error', (error) => {
      failure ??= error;
    });
    child.on('close', (code) => {
      clearTimeout(timeout);
      if (killing) {
        clearTimeout(killing);
        kill(true);
      }
      options.signal?.removeEventListener('abort', canceled);
      if (failure) reject(failure);
      else if (code !== 0) reject(new Error(`插件包子进程退出，退出码 ${code}。`));
      else resolve(Buffer.concat(output));
    });
  });
}
