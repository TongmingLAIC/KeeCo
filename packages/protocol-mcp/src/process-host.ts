/**
 * B06/V89 production stdio process host. The runtime transport and its
 * cancel/exit semantics were always real; what was missing is a composition
 * root that OWNS the child. This host is that owner: it spawns only operator
 * approved executables (the same trust posture as sandbox tools — an
 * absolute entry path declared by the operator, never a package claim, never
 * the network), passes EXACTLY the leased environment (the host environment
 * is never inherited), and confirms every process and pipe closed before a
 * release is acknowledged. A child that ignores SIGTERM is SIGKILLed after
 * the grace deadline; an exit that cannot be confirmed rejects close() — an
 * orphan is a reported failure, never a silent leak.
 */
import { spawn, type ChildProcess } from 'node:child_process';
import { isAbsolute } from 'node:path';
import { McpBoundaryError, type McpOwnedProcess, type McpProcessHost } from './types.js';

/** One operator-approved executable: id → entry + fixed argv prefix. */
export interface ApprovedMcpExecutable {
  /** Absolute entry path on disk; the composition root vouches for these bytes. */
  readonly entry: string;
  /** Fixed leading arguments; per-call arguments never reach the spawn. */
  readonly args?: readonly string[];
  /** Host-derived package working directory and public environment, never caller overrides. */
  readonly cwd?: string;
  readonly environment?: Readonly<Record<string, string>>;
}

export interface NodeProcessHostOptions {
  /** The entire spawnable set; an executableId absent here is refused, not guessed. */
  readonly executables: Readonly<Record<string, ApprovedMcpExecutable>>;
  /** Grace between SIGTERM and SIGKILL during close(). Default 5s. */
  readonly killGraceMs?: number;
  /** Bounded diagnostic sink; never an execution authority. */
  onDiagnostic?(event: { name: string; message: string }): void;
}

export interface NodeProcessHostHandle extends McpProcessHost {
  /** Test/inspection only: children spawned and confirmed exited so far. */
  stats(): { spawned: number; exited: number };
}

export function createNodeProcessHost(options: NodeProcessHostOptions): NodeProcessHostHandle {
  const killGraceMs = options.killGraceMs ?? 5_000;
  let spawned = 0;
  let exited = 0;
  const report = (name: string, message: string): void => {
    try {
      options.onDiagnostic?.({ name, message });
    } catch {
      // Diagnostics are observations, never authority.
    }
  };
  return {
    stats() {
      return { spawned, exited };
    },
    async open(input) {
      if (input.connection.transport.kind !== 'stdio')
        throw new McpBoundaryError('transport_not_stdio');
      const executableId = input.connection.transport.executableId;
      const executable = Object.hasOwn(options.executables, executableId)
        ? (options.executables[executableId] ?? null)
        : null;
      if (!executable || typeof executable.entry !== 'string' || !isAbsolute(executable.entry)) {
        report(
          'executable_not_approved',
          `stdio executable ${input.connection.transport.executableId} is not in the operator-approved set; refusing to spawn anything`
        );
        throw new McpBoundaryError('executable_not_approved');
      }
      if (input.signal.aborted) throw new McpBoundaryError('canceled');
      let child: ChildProcess;
      try {
        child = spawn(executable.entry, [...(executable.args ?? [])], {
          // EXACTLY the leased environment — never a merge, never an inherit.
          env: { ...executable.environment, ...input.environment },
          ...(executable.cwd ? { cwd: executable.cwd } : {}),
          stdio: ['pipe', 'pipe', 'pipe'],
          shell: false
        });
      } catch (error) {
        report('spawn_failed', String(error));
        throw new McpBoundaryError('spawn_failed');
      }
      spawned += 1;
      let dead = false;
      let settled = false;
      // 'error' (e.g. ENOENT on the approved entry) may fire WITHOUT 'close';
      // both settle the death — close() must never hang on a child that
      // never ran, and an exit is confirmed by whichever fires first.
      const died = new Promise<void>((resolve) => {
        const settle = (): void => {
          if (settled) return;
          settled = true;
          dead = true;
          exited += 1;
          resolve();
        };
        child.once('close', settle);
        child.once('error', (error) => {
          report('spawn_failed', `stdio child failed: ${String(error)}`);
          settle();
        });
      });
      let closing: Promise<void> | undefined;
      const stdin = child.stdin;
      const stdout = child.stdout;
      const stderr = child.stderr;
      if (!stdin || !stdout || !stderr) {
        // Pipes were requested; their absence means the child died at spawn.
        child.kill('SIGKILL');
        throw new McpBoundaryError('spawn_failed');
      }
      const owned: McpOwnedProcess = {
        stdin,
        stdout,
        stderr,
        exited: died,
        close: () =>
          (closing ??= (async () => {
            child.kill('SIGTERM');
            let graceTimer: ReturnType<typeof setTimeout> | undefined;
            const grace = new Promise<void>((resolve) => {
              graceTimer = setTimeout(resolve, killGraceMs);
              graceTimer.unref?.();
            });
            try {
              await Promise.race([died, grace]);
            } finally {
              if (graceTimer) clearTimeout(graceTimer);
            }
            if (!dead) {
              report('kill_escalated', 'stdio child ignored SIGTERM; escalating to SIGKILL');
              child.kill('SIGKILL');
            }
            stdin.destroy();
            stdout.destroy();
            stderr.destroy();
            await died;
          })())
      };
      const onAbort = (): void => {
        // The admission signal died before the transport took ownership:
        // this process is ours, never an orphan.
        void owned.close().catch(() => undefined);
      };
      input.signal.addEventListener('abort', onAbort, { once: true });
      void died.finally(() => {
        input.signal.removeEventListener('abort', onAbort);
      });
      return owned;
    }
  };
}
