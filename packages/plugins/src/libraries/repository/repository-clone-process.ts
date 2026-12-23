import { spawn, execFile, type ChildProcess } from 'node:child_process';
import { isRepositoryGitEnvironment } from './repository-git-process-protocol.js';

/** Private worker: losing the host IPC channel stops the entire Git process group. */
if (process.send && process.argv[2] === '--keeco-git-worker') {
  let child: ChildProcess | undefined,
    stopping = false,
    launched = false;
  let force: ReturnType<typeof setTimeout> | undefined;
  const send = (message: object) => {
    if (process.connected) process.send?.(message, () => {});
  };
  const kill = (hard = false) => {
    if (!child?.pid) return;
    if (process.platform === 'win32')
      execFile(
        'taskkill',
        ['/pid', String(child.pid), '/T', '/F'],
        { windowsHide: true },
        () => {}
      );
    else {
      try {
        process.kill(-child.pid, hard ? 'SIGKILL' : 'SIGTERM');
      } catch {
        child.kill(hard ? 'SIGKILL' : 'SIGTERM');
      }
    }
  };
  const stop = () => {
    stopping = true;
    if (!child) process.exit(1);
    kill();
    force ??= setTimeout(() => kill(true), 1000);
  };
  process.on('disconnect', stop);
  process.on('SIGTERM', stop);
  process.on('SIGINT', stop);
  process.on('message', (message: unknown) => {
    const input = message as {
      cancel?: boolean;
      argv?: unknown;
      cwd?: unknown;
      capture?: boolean;
      timeoutMs?: number;
      env?: unknown;
    };
    if (input?.cancel) {
      stop();
      return;
    }
    if (
      launched ||
      stopping ||
      !Array.isArray(input?.argv) ||
      !input.argv.every((arg) => typeof arg === 'string') ||
      typeof input.cwd !== 'string'
    )
      return;
    launched = true;
    if (!isRepositoryGitEnvironment(input.env)) {
      process.send?.({ type: 'result', code: null, spawnFailed: true }, () => process.exit(1));
      return;
    }
    child = spawn('git', input.argv as string[], {
      cwd: input.cwd,
      env: input.env,
      detached: process.platform !== 'win32',
      windowsHide: true,
      stdio: ['ignore', input.capture ? 'pipe' : 'ignore', 'pipe']
    });
    let stdout = '',
      outputBytes = 0,
      overflow = false,
      timedOut = false;
    const timer =
      input.timeoutMs && Number.isFinite(input.timeoutMs)
        ? setTimeout(
            () => {
              timedOut = true;
              stop();
            },
            Math.max(1, Math.min(input.timeoutMs, 600_000))
          )
        : undefined;
    child.stdout?.setEncoding('utf8');
    child.stdout?.on('data', (chunk: string) => {
      outputBytes += Buffer.byteLength(chunk);
      if (outputBytes > 2 * 1024 * 1024) {
        overflow = true;
        stop();
      } else stdout += chunk;
    });
    let partial = '',
      authenticationFailed = false,
      diskFull = false;
    child.once('spawn', () => send({ type: 'started', pid: child?.pid }));
    child.stderr?.on('data', (chunk: Buffer) => {
      partial = (partial + chunk.toString('utf8')).slice(-8192);
      authenticationFailed ||= /Authentication failed|could not read Username|403|401/.test(
        partial
      );
      diskFull ||= /No space left/.test(partial);
      const lines = partial.split(/[\r\n]/);
      partial = lines.pop() ?? '';
      for (const line of lines) {
        const match = /^(Receiving objects|Resolving deltas|Updating files):\s+(\d{1,3})%/.exec(
          line
        );
        if (match)
          send({
            type: 'progress',
            phase:
              match[1] === 'Receiving objects'
                ? 'receiving'
                : match[1] === 'Resolving deltas'
                  ? 'resolving'
                  : 'checkout',
            percent: Math.min(Number(match[2]), 100)
          });
      }
    });
    child.once('error', () => send({ type: 'result', code: null, spawnFailed: true }));
    child.once('close', (code) => {
      // The leader can exit before a transport helper, even on success. No
      // helper may outlive this command's authority or keep its credentials.
      kill(true);
      if (force) clearTimeout(force);
      if (timer) clearTimeout(timer);
      child = undefined;
      const result = {
        type: 'result',
        code,
        authenticationFailed,
        diskFull,
        timedOut,
        ...(input.capture ? { stdout, overflow } : {})
      };
      if (process.connected) process.send?.(result, () => process.exit(code === 0 ? 0 : 1));
      else process.exit(code === 0 ? 0 : 1);
    });
  });
}
