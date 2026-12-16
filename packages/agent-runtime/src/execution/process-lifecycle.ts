import { spawn, type ChildProcess, type SpawnOptions } from 'node:child_process';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';

const execFileAsync = promisify(execFile);

export interface CleanupResult {
  readonly released: boolean;
  readonly parentExited: boolean;
  readonly remainingPids: readonly number[];
  readonly pipesClosed: boolean;
  readonly reason: string | null;
}

export interface TerminateOptions {
  /** SIGTERM grace before SIGKILL. */
  readonly graceMs?: number;
  /** How long to wait for the owned group to empty after SIGKILL. */
  readonly confirmMs?: number;
}

const DEFAULT_GRACE_MS = 400;
const DEFAULT_CONFIRM_MS = 5_000;

export function clip(text: string, width: number): string {
  const flat = text.replace(/\s+/g, ' ').trim();
  if (flat.length <= width) return flat;
  // Leave room for the ellipsis, and never end on a high surrogate. A cut
  // between an emoji's pair is persisted as U+FFFD in sandbox diagnostics.
  let end = Math.max(0, width - 1);
  const code = end > 0 ? flat.charCodeAt(end - 1) : 0;
  if (code >= 0xd800 && code <= 0xdbff) end -= 1;
  return `${flat.slice(0, end)}…`;
}

export function redactDiagnostic(text: string): string {
  return clip(
    text
      .replace(
        /(authorization|api[_-]?key|token|secret|password|credential)\s*[:=]\s*\S+/gi,
        '$1=***'
      )
      .replace(/Bearer\s+\S+/gi, 'Bearer ***'),
    240
  );
}

/** Longest UTF-8 prefix of `text` whose byte length is <= maxBytes. */
export function utf8BytePrefix(
  text: string,
  maxBytes: number
): { text: string; bytes: number; truncated: boolean } {
  if (!Number.isFinite(maxBytes) || maxBytes <= 0) {
    return { text: '', bytes: 0, truncated: Buffer.byteLength(text, 'utf8') > 0 };
  }
  const buf = Buffer.from(text, 'utf8');
  if (buf.length <= maxBytes) return { text, bytes: buf.length, truncated: false };
  let end = maxBytes;
  while (end > 0 && (buf[end]! & 0xc0) === 0x80) end -= 1;
  const sliced = buf.subarray(0, end);
  return { text: sliced.toString('utf8'), bytes: sliced.length, truncated: true };
}

export function spawnOwned(argv: readonly string[], options: SpawnOptions): ChildProcess {
  if (argv.length === 0) throw new Error('spawn argv must not be empty');
  return spawn(argv[0]!, argv.slice(1), {
    ...options,
    detached: process.platform !== 'win32',
    stdio: options.stdio ?? ['pipe', 'pipe', 'pipe']
  });
}

interface ProcessTableRow {
  readonly pid: number;
  readonly ppid: number;
  readonly pgid: number;
}

async function readProcessTable(): Promise<ProcessTableRow[]> {
  if (process.platform === 'win32') return [];
  try {
    const { stdout } = await execFileAsync('ps', ['-axo', 'pid=,ppid=,pgid='], {
      encoding: 'utf8',
      timeout: 2_000,
      maxBuffer: 2 * 1024 * 1024
    });
    const rows: ProcessTableRow[] = [];
    for (const line of stdout.split('\n')) {
      const match = line.trim().match(/^(\d+)\s+(\d+)\s+(\d+)$/);
      if (!match) continue;
      const pid = Number(match[1]);
      const ppid = Number(match[2]);
      const pgid = Number(match[3]);
      if (![pid, ppid, pgid].every((value) => Number.isInteger(value) && value >= 0)) continue;
      if (pid > 0) rows.push({ pid, ppid, pgid });
    }
    return rows;
  } catch (cause) {
    throw new Error('process_table_unavailable', { cause });
  }
}

export async function listProcessGroup(pgid: number): Promise<number[]> {
  if (!Number.isInteger(pgid) || pgid <= 0) return [];
  const rows = await readProcessTable();
  return rows.filter((row) => row.pgid === pgid).map((row) => row.pid);
}

/**
 * Union of the POSIX process group and the live ppid tree rooted at `rootPid`.
 * A detached child (new session, ppid 1) is invisible here; Seatbelt must
 * deny process-fork so that case cannot be created.
 */
export async function listOwnedContainment(rootPid: number): Promise<number[]> {
  if (!Number.isInteger(rootPid) || rootPid <= 0) return [];
  const rows = await readProcessTable();
  const byParent = new Map<number, number[]>();
  for (const row of rows) {
    const siblings = byParent.get(row.ppid);
    if (siblings) siblings.push(row.pid);
    else byParent.set(row.ppid, [row.pid]);
  }
  const owned = new Set<number>();
  for (const row of rows) {
    if (row.pgid === rootPid) owned.add(row.pid);
  }
  const queue = [rootPid];
  if (rows.some((row) => row.pid === rootPid)) owned.add(rootPid);
  while (queue.length > 0) {
    const current = queue.shift()!;
    for (const child of byParent.get(current) ?? []) {
      if (owned.has(child)) continue;
      owned.add(child);
      queue.push(child);
    }
  }
  return [...owned];
}

export async function pidAlive(pid: number): Promise<boolean> {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

function signalGroup(pgid: number, signal: NodeJS.Signals): void {
  try {
    process.kill(-pgid, signal);
  } catch {
    // Group gone or we are not allowed; fall through to per-pid.
  }
}

function signalPid(pid: number, signal: NodeJS.Signals): void {
  try {
    process.kill(pid, signal);
  } catch {
    // Already gone.
  }
}

async function waitMs(ms: number): Promise<void> {
  await new Promise((resolve) => setTimeout(resolve, ms));
}

async function waitUntil(
  predicate: () => Promise<boolean>,
  budgetMs: number,
  stepMs = 50
): Promise<boolean> {
  const start = Date.now();
  while (Date.now() - start < budgetMs) {
    if (await predicate()) return true;
    await waitMs(stepMs);
  }
  return predicate();
}

export async function closeChildPipes(child: ChildProcess, timeoutMs = 250): Promise<boolean> {
  const streams = [child.stdin, child.stdout, child.stderr, child.stdio[3]];
  const pending: Promise<void>[] = [];
  for (const stream of streams) {
    if (!stream) continue;
    if ('destroyed' in stream && stream.destroyed) continue;
    pending.push(
      new Promise<void>((resolve) => {
        const done = (): void => resolve();
        stream.once('close', done);
        stream.once('end', done);
        stream.once('error', done);
        try {
          if ('destroy' in stream && typeof stream.destroy === 'function') stream.destroy();
        } catch {
          resolve();
        }
      })
    );
  }
  if (pending.length === 0) return true;
  let closed = false;
  await Promise.race([
    Promise.all(pending).then(() => {
      closed = true;
    }),
    waitMs(timeoutMs)
  ]);
  return closed || streams.every((stream) => !stream || Boolean(stream.destroyed));
}

/**
 * Stop admission, signal the owned POSIX process group, and confirm every
 * remaining member plus pipe handles are gone. Parent exit alone is not
 * success. A timeout never reports released=true.
 */
export async function terminateProcessGroup(
  child: ChildProcess,
  options: TerminateOptions = {}
): Promise<CleanupResult> {
  const graceMs = options.graceMs ?? DEFAULT_GRACE_MS;
  const confirmMs = options.confirmMs ?? DEFAULT_CONFIRM_MS;
  const pgid = child.pid ?? 0;
  const parentAlreadyExited = child.exitCode !== null || child.signalCode !== null;

  if (process.platform === 'win32') {
    if (child.pid) {
      spawn('taskkill', ['/pid', String(child.pid), '/T', '/F'], { stdio: 'ignore' });
    }
    const pipesClosed = await closeChildPipes(child);
    return {
      released: false,
      parentExited: parentAlreadyExited || child.exitCode !== null,
      remainingPids: child.pid ? [child.pid] : [],
      pipesClosed,
      reason: 'windows_tree_unproven'
    };
  }

  if (pgid <= 0) {
    const pipesClosed = await closeChildPipes(child);
    return {
      released: pipesClosed,
      parentExited: true,
      remainingPids: [],
      pipesClosed,
      reason: pipesClosed ? null : 'pipes_unclosed'
    };
  }

  try {
    child.stdin?.end();
  } catch {
    // Admission already closed or the parent already exited.
  }
  signalGroup(pgid, 'SIGTERM');
  signalPid(pgid, 'SIGTERM');
  try {
    await waitUntil(async () => (await listOwnedContainment(pgid)).length === 0, graceMs);

    let remaining = await listOwnedContainment(pgid);
    if (remaining.length > 0) {
      signalGroup(pgid, 'SIGKILL');
      for (const pid of remaining) signalPid(pid, 'SIGKILL');
      try {
        child.kill('SIGKILL');
      } catch {
        // Parent already gone.
      }
    }

    const empty = await waitUntil(
      async () => (await listOwnedContainment(pgid)).length === 0,
      confirmMs
    );
    remaining = await listOwnedContainment(pgid);
    const parentExited =
      child.exitCode !== null || child.signalCode !== null || !(await pidAlive(pgid));
    const pipesClosed = await closeChildPipes(child);
    const groupGone = empty && remaining.length === 0 && pipesClosed;

    if (!groupGone) {
      return {
        released: false,
        parentExited,
        remainingPids: remaining,
        pipesClosed,
        reason: `containment_still_alive:${remaining.join(',')}`
      };
    }
    return {
      released: true,
      parentExited: true,
      remainingPids: [],
      pipesClosed,
      reason: null
    };
  } catch {
    // Failure to inspect containment is uncertainty, never proof of release.
    signalGroup(pgid, 'SIGKILL');
    signalPid(pgid, 'SIGKILL');
    const pipesClosed = await closeChildPipes(child);
    return {
      released: false,
      parentExited: child.exitCode !== null || child.signalCode !== null,
      remainingPids: [pgid],
      pipesClosed,
      reason: 'process_table_unavailable'
    };
  }
}
