import { newEntityId } from '@keeco/ids';
import type { ChildProcess } from 'node:child_process';
import {
  redactDiagnostic,
  spawnOwned,
  terminateProcessGroup,
  utf8BytePrefix,
  type CleanupResult
} from './process-lifecycle.js';
import {
  IsolationPolicyError,
  assertStdioProfile,
  canonicalExistingPath,
  macosSystemReadRoots,
  mergeDenyRead,
  nodeRuntimeReadRoots,
  uniquePaths,
  writeStdioSeatbelt,
  STDIO_PROFILE_ID,
  STDIO_PROFILE_VERSION
} from './sandbox-policy.js';
import { mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { tmpdir } from 'node:os';
import { WorkspaceAccess, WorkspaceAccessError, type WorkspaceGrant } from './workspace-access.js';

export interface TerminalCreateInput {
  readonly sessionId: string;
  readonly turnId: string;
  readonly argv: readonly string[];
  readonly cwd?: string;
  readonly env?: Readonly<Record<string, string>>;
}

export interface TerminalHandle {
  readonly id: string;
  readonly sessionId: string;
  readonly turnId: string;
}

export interface TerminalOutput {
  readonly stdout: string;
  readonly stderr: string;
  readonly truncated: boolean;
  readonly exitCode: number | null;
  readonly signal: NodeJS.Signals | null;
}

interface LiveTerminal {
  readonly identity: Readonly<TerminalHandle>;
  readonly child: ChildProcess;
  readonly scratch: string;
  stdout: string;
  stderr: string;
  truncated: boolean;
  bytes: number;
  exitCode: number | null;
  signal: NodeJS.Signals | null;
  exited: Promise<void>;
  released: boolean;
}

/**
 * Workspace terminals: opaque handles bound to the injecting grant's
 * session/turn. argv only (no shell), cwd contained, env from the allowlist.
 */
export class WorkspaceTerminalService {
  private readonly terminals = new Map<string, LiveTerminal>();
  private readonly allowedEnvKeys: ReadonlySet<string>;
  private readonly maxOutputBytes: number;

  constructor(
    private readonly access: WorkspaceAccess,
    options: { allowedEnvKeys?: readonly string[] } = {}
  ) {
    this.allowedEnvKeys = new Set(options.allowedEnvKeys ?? []);
    this.maxOutputBytes = access.grant.maxOutputBytes ?? Number.POSITIVE_INFINITY;
  }

  async create(input: TerminalCreateInput): Promise<TerminalHandle> {
    this.access.assert('terminal', input.sessionId, input.turnId);
    if (input.argv.length === 0) {
      throw new WorkspaceAccessError('invalid_args', '终端 argv 不能为空');
    }
    const executable = canonicalExistingPath(input.argv[0]!, 'terminal.argv[0]');
    const cwdRequested = input.cwd ?? this.access.workspaceRoot;
    const cwd = this.access.contain(cwdRequested, 'terminal').path;
    if (input.env) {
      for (const key of Object.keys(input.env)) {
        if (!this.allowedEnvKeys.has(key)) {
          throw new WorkspaceAccessError('env_refused', `终端环境变量名 ${key} 不在授权白名单中`);
        }
      }
    }
    assertStdioProfile({
      id: STDIO_PROFILE_ID,
      version: STDIO_PROFILE_VERSION,
      network: 'none'
    });
    const scratch = realpathSync(mkdtempSync(join(tmpdir(), 'keeco-term-')));
    let child: ChildProcess;
    try {
      const denyRead = mergeDenyRead();
      const seatbelt = writeStdioSeatbelt(scratch, {
        agentBin: executable,
        denyRead,
        readRoots: uniquePaths([
          ...macosSystemReadRoots(),
          ...nodeRuntimeReadRoots(),
          dirname(executable),
          this.access.workspaceRoot,
          scratch,
          ...this.access.extraReadRoots,
          ...this.access.extraWriteRoots
        ]),
        writeRoots: uniquePaths([
          this.access.workspaceRoot,
          scratch,
          ...this.access.extraWriteRoots
        ])
      });
      child = spawnOwned([...seatbelt.argvPrefix, ...input.argv], {
        cwd,
        env: { TMPDIR: scratch, HOME: scratch, ...(input.env ?? {}) },
        stdio: ['ignore', 'pipe', 'pipe']
      });
      if (child.pid === undefined) {
        child.on('error', () => undefined);
        throw new IsolationPolicyError('spawn_failed', '终端子进程未获得 pid');
      }
    } catch (error) {
      try {
        rmSync(scratch, { recursive: true, force: true });
      } catch {
        // Preserve the original launch failure if scratch cleanup also fails.
      }
      throw error;
    }
    const identity = Object.freeze({
      id: newEntityId(),
      sessionId: input.sessionId,
      turnId: input.turnId
    });
    let resolveExited!: () => void;
    let settled = false;
    const settle = (): void => {
      if (settled) return;
      settled = true;
      resolveExited();
    };
    const exited = new Promise<void>((resolve) => {
      resolveExited = resolve;
    });
    const live: LiveTerminal = {
      identity,
      child,
      scratch,
      stdout: '',
      stderr: '',
      truncated: false,
      bytes: 0,
      exitCode: null,
      signal: null,
      released: false,
      exited
    };
    child.once('exit', (code, signal) => {
      live.exitCode = code;
      live.signal = signal;
      settle();
    });
    child.on('error', (error: NodeJS.ErrnoException) => {
      if (error.syscall === 'kill') return;
      if (!settled && !live.truncated && live.stderr.length === 0) {
        appendBudgetedOutput(live, 'stderr', redactDiagnostic(error.message), this.maxOutputBytes);
      }
      settle();
    });
    captureBudgeted(child.stdout, live, 'stdout', this.maxOutputBytes);
    captureBudgeted(child.stderr, live, 'stderr', this.maxOutputBytes);
    this.terminals.set(identity.id, live);
    return Object.freeze({ ...identity });
  }

  output(handle: TerminalHandle): TerminalOutput {
    const live = this.lookup(handle, 'use');
    if (live.truncated)
      throw new WorkspaceAccessError(
        'output_limit_exceeded',
        '终端输出超出显式授权上限；部分输出未交付。'
      );
    return {
      stdout: live.stdout,
      stderr: live.stderr,
      truncated: live.truncated,
      exitCode: live.exitCode,
      signal: live.signal
    };
  }

  async wait(handle: TerminalHandle): Promise<TerminalOutput> {
    const live = this.lookup(handle, 'use');
    await live.exited;
    return this.output(handle);
  }

  async kill(handle: TerminalHandle): Promise<CleanupResult> {
    const live = this.lookup(handle, 'cleanup');
    return terminateProcessGroup(live.child);
  }

  async release(handle: TerminalHandle): Promise<CleanupResult> {
    const live = this.lookup(handle, 'cleanup');
    const cleanup = await terminateProcessGroup(live.child);
    try {
      rmSync(live.scratch, { recursive: true, force: true });
    } catch {
      live.released = true;
      this.terminals.delete(handle.id);
      if (cleanup.released) {
        return { ...cleanup, released: false, reason: 'scratch_unremoved' };
      }
      return cleanup;
    }
    live.released = true;
    this.terminals.delete(handle.id);
    return cleanup;
  }

  async releaseAll(): Promise<CleanupResult[]> {
    const results: CleanupResult[] = [];
    for (const live of [...this.terminals.values()]) {
      results.push(await this.release({ ...live.identity }));
    }
    return results;
  }

  private lookup(handle: TerminalHandle, mode: 'use' | 'cleanup'): LiveTerminal {
    if (mode === 'use') {
      this.access.assert('terminal', handle.sessionId, handle.turnId);
    } else if (
      handle.sessionId !== this.access.grant.sessionId ||
      handle.turnId !== this.access.grant.turnId
    ) {
      throw new WorkspaceAccessError(
        'grant_mismatch',
        '工作区授权绑定到单个会话/回合；一次性允许不会延续'
      );
    }
    const live = this.terminals.get(handle.id);
    if (!live || live.released) {
      throw new WorkspaceAccessError('unknown_terminal', `终端 ${handle.id} 不属于此授权`);
    }
    if (live.identity.sessionId !== handle.sessionId || live.identity.turnId !== handle.turnId) {
      throw new WorkspaceAccessError('grant_mismatch', '终端句柄绑定到另一个会话/回合');
    }
    return live;
  }
}

export function workspaceTerminalsFromGrant(
  grant: WorkspaceGrant,
  options?: { allowedEnvKeys?: readonly string[] }
): { access: WorkspaceAccess; terminals: WorkspaceTerminalService } {
  const access = new WorkspaceAccess(grant);
  return {
    access,
    terminals: new WorkspaceTerminalService(
      access,
      options?.allowedEnvKeys === undefined ? {} : { allowedEnvKeys: options.allowedEnvKeys }
    )
  };
}

function appendBudgetedOutput(
  live: LiveTerminal,
  which: 'stdout' | 'stderr',
  text: string,
  budget: number
): void {
  const remaining = budget - live.bytes;
  if (remaining <= 0) {
    live.truncated = true;
    return;
  }
  const prefix =
    remaining === Infinity
      ? { text, bytes: Buffer.byteLength(text, 'utf8'), truncated: false }
      : utf8BytePrefix(text, remaining);
  live.bytes += prefix.bytes;
  if (which === 'stdout') live.stdout += prefix.text;
  else live.stderr += redactDiagnostic(prefix.text);
  if (prefix.truncated || Buffer.byteLength(text, 'utf8') > remaining) live.truncated = true;
}

function captureBudgeted(
  stream: NodeJS.ReadableStream | null,
  live: LiveTerminal,
  which: 'stdout' | 'stderr',
  budget: number
): void {
  if (!stream) return;
  stream.setEncoding('utf8');
  stream.on('data', (chunk: string) => {
    appendBudgetedOutput(live, which, chunk, budget);
  });
  stream.on('error', () => undefined);
}

export { IsolationPolicyError };
