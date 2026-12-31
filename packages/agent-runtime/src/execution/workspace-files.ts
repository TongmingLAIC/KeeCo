import { existsSync, mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { tmpdir } from 'node:os';
import { WorkspaceAccess, WorkspaceAccessError, type WorkspaceGrant } from './workspace-access.js';
import {
  IsolationPolicyError,
  macosSystemReadRoots,
  mergeDenyRead,
  nodeArgvForHost,
  nodeRuntimeReadRoots,
  seatbeltAvailable,
  uniquePaths,
  writeStdioSeatbelt
} from './sandbox-policy.js';

/** 1-based inclusive line window; `end` defaults to `start + MAX_LINE_RANGE - 1`. */
export interface FileLineRange {
  readonly start: number;
  readonly end?: number;
}

/** Largest number of lines one ranged read may return. */
export const MAX_LINE_RANGE = 10_000;

export interface FileReadInput {
  readonly sessionId: string;
  readonly turnId: string;
  readonly path: string;
  readonly encoding?: 'utf8';
  /** Preferred form; `lineStart`/`lineEnd` remain as the legacy spelling. */
  readonly lineRange?: FileLineRange;
  readonly lineStart?: number;
  readonly lineEnd?: number;
}

export interface FileReadResult {
  readonly content: string;
  readonly bytes: number;
  /** Total lines in the file (present for ranged reads). */
  readonly lineCount?: number;
  /** Effective 1-based inclusive window that was returned. */
  readonly lineRange?: { readonly start: number; readonly end: number };
}

export interface FileWriteInput {
  readonly sessionId: string;
  readonly turnId: string;
  readonly path: string;
  readonly content: string;
  readonly encoding?: 'utf8';
}

interface HostRequest {
  readonly op: 'read' | 'write';
  readonly path: string;
  readonly roots: readonly string[];
  readonly writeRoots: readonly string[];
  readonly content?: string;
  readonly maxReadBytes: number;
  readonly maxWriteBytes: number;
  readonly lineStart?: number;
  readonly lineEnd?: number;
}

interface HostResponse {
  readonly ok: boolean;
  readonly code?: string;
  readonly message?: string;
  readonly content?: string;
  readonly bytes?: number;
  readonly path?: string;
  readonly lineCount?: number;
  readonly lineStart?: number;
  readonly lineEnd?: number;
}

function requirePositiveInteger(value: unknown, name: string): number {
  if (typeof value !== 'number' || !Number.isInteger(value) || value < 1) {
    throw new WorkspaceAccessError('invalid_args', `${name} 必须是正整数`);
  }
  return value;
}

/**
 * Validates the requested window before any I/O. Returns 1-based inclusive
 * bounds or null when the whole file is wanted.
 */
export function resolveLineRange(
  input: Pick<FileReadInput, 'lineRange' | 'lineStart' | 'lineEnd'>
): { start: number; end: number } | null {
  if (
    input.lineRange !== undefined &&
    (input.lineStart !== undefined || input.lineEnd !== undefined)
  ) {
    throw new WorkspaceAccessError('invalid_args', 'lineRange 与 lineStart/lineEnd 只能二选一');
  }
  let start: number | undefined;
  let end: number | undefined;
  if (input.lineRange !== undefined) {
    if (typeof input.lineRange !== 'object' || input.lineRange === null) {
      throw new WorkspaceAccessError('invalid_args', 'lineRange 必须是对象');
    }
    start = requirePositiveInteger(input.lineRange.start, 'lineRange.start');
    end =
      input.lineRange.end === undefined
        ? undefined
        : requirePositiveInteger(input.lineRange.end, 'lineRange.end');
  } else if (input.lineStart !== undefined || input.lineEnd !== undefined) {
    start =
      input.lineStart === undefined ? 1 : requirePositiveInteger(input.lineStart, 'lineStart');
    end =
      input.lineEnd === undefined ? undefined : requirePositiveInteger(input.lineEnd, 'lineEnd');
  } else {
    return null;
  }
  if (end === undefined) end = start + MAX_LINE_RANGE - 1;
  if (end < start) {
    throw new WorkspaceAccessError('invalid_args', '行范围结束不能早于开始');
  }
  if (end - start + 1 > MAX_LINE_RANGE) {
    throw new WorkspaceAccessError('invalid_args', `行范围最多覆盖 ${MAX_LINE_RANGE} 行`);
  }
  return { start, end };
}

/**
 * Workspace file port. Actual open/mkdir/rename run inside a Seatbelt helper
 * that can only read/write approved roots, so an ancestor symlink swap cannot
 * deliver foreign bytes to the gateway. O_NOFOLLOW still applies to the last
 * component; it is not sufficient by itself.
 */
export class WorkspaceFileService {
  constructor(private readonly access: WorkspaceAccess) {}

  /**
   * Bounded read: at most `maxReadBytes + 1` bytes ever leave the disk (past
   * the budget the whole call is `too_large`), the bytes must be valid UTF-8
   * (`encoding_invalid` otherwise — never a partial code point or U+FFFD
   * substitution), and a line window is validated before I/O.
   */
  read(input: FileReadInput): FileReadResult {
    this.access.assert('read', input.sessionId, input.turnId);
    if (input.encoding !== undefined && input.encoding !== 'utf8') {
      throw new WorkspaceAccessError('encoding_unsupported', '仅实现 utf8 文件编码');
    }
    const range = resolveLineRange(input);
    const contained = this.access.contain(input.path, 'read');
    const result = runFileHost({
      op: 'read',
      path: contained.path,
      roots: uniquePaths([
        this.access.workspaceRoot,
        ...this.access.extraReadRoots,
        ...this.access.extraWriteRoots
      ]),
      writeRoots: [],
      maxReadBytes: this.access.grant.maxReadBytes,
      maxWriteBytes: this.access.grant.maxWriteBytes,
      ...(range ? { lineStart: range.start, lineEnd: range.end } : {})
    });
    return {
      content: result.content ?? '',
      bytes: result.bytes ?? 0,
      ...(result.lineCount !== undefined ? { lineCount: result.lineCount } : {}),
      ...(result.lineStart !== undefined && result.lineEnd !== undefined
        ? { lineRange: { start: result.lineStart, end: result.lineEnd } }
        : {})
    };
  }

  write(input: FileWriteInput): { path: string; bytes: number } {
    this.access.assert('write', input.sessionId, input.turnId);
    if (input.encoding !== undefined && input.encoding !== 'utf8') {
      throw new WorkspaceAccessError('encoding_unsupported', '仅实现 utf8 文件编码');
    }
    const bytes = Buffer.byteLength(input.content, 'utf8');
    if (bytes > this.access.grant.maxWriteBytes) {
      throw new WorkspaceAccessError(
        'too_large',
        `写入超过 maxWriteBytes=${this.access.grant.maxWriteBytes}`
      );
    }
    const contained = this.access.contain(input.path, 'write');
    const result = runFileHost({
      op: 'write',
      path: contained.path,
      roots: uniquePaths([this.access.workspaceRoot, ...this.access.extraWriteRoots]),
      writeRoots: uniquePaths([this.access.workspaceRoot, ...this.access.extraWriteRoots]),
      content: input.content,
      maxReadBytes: this.access.grant.maxReadBytes,
      maxWriteBytes: this.access.grant.maxWriteBytes
    });
    return { path: result.path ?? contained.path, bytes: result.bytes ?? bytes };
  }
}

export function workspaceFilesFromGrant(grant: WorkspaceGrant): {
  access: WorkspaceAccess;
  files: WorkspaceFileService;
} {
  const access = new WorkspaceAccess(grant);
  return { access, files: new WorkspaceFileService(access) };
}

/**
 * The helper must match the module that spawns it: running from `.ts` source
 * (tests, tsx) uses the sibling source so a stale `dist/` can never answer
 * for it; running from compiled `.js` uses the compiled sibling.
 */
function resolveFileHostPath(): string {
  const self = fileURLToPath(import.meta.url);
  const dir = dirname(self);
  const source = join(dir, 'workspace-file-host.ts');
  const compiledHere = join(dir, 'workspace-file-host.js');
  if (self.endsWith('.ts') && existsSync(source)) return source;
  if (existsSync(compiledHere)) return compiledHere;
  const distHost = join(dir, '../../dist/execution/workspace-file-host.js');
  if (existsSync(distHost)) return distHost;
  if (existsSync(source)) return source;
  return compiledHere;
}

function runFileHost(request: HostRequest): HostResponse {
  if (!seatbeltAvailable()) {
    throw new WorkspaceAccessError(
      'platform_unsupported',
      '工作区文件 I/O 需要 macOS Seatbelt；进程内打开无法避免竞态'
    );
  }
  const scratch = realpathSync(mkdtempSync(join(tmpdir(), 'keeco-file-')));
  try {
    const hostPath = resolveFileHostPath();
    const readRoots = uniquePaths([
      ...macosSystemReadRoots(),
      ...nodeRuntimeReadRoots(),
      dirname(hostPath),
      scratch,
      ...request.roots,
      ...request.writeRoots
    ]);
    const writeRoots = uniquePaths([scratch, ...request.writeRoots]);
    const seatbelt = writeStdioSeatbelt(scratch, {
      agentBin: process.execPath,
      denyRead: mergeDenyRead(),
      readRoots,
      writeRoots
    });
    const argv = [...seatbelt.argvPrefix, process.execPath, ...nodeArgvForHost(hostPath)];
    const spawned = spawnSync(argv[0]!, argv.slice(1), {
      cwd: scratch,
      env: { HOME: scratch, TMPDIR: scratch },
      encoding: 'utf8',
      input: `${JSON.stringify(request)}\n`,
      timeout: 15_000,
      maxBuffer: 2 * 1024 * 1024
    });
    if (spawned.error) {
      throw new WorkspaceAccessError('path_denied', spawned.error.message);
    }
    const line = (spawned.stdout ?? '').trim().split('\n').at(-1) ?? '';
    let parsed: HostResponse;
    try {
      parsed = JSON.parse(line) as HostResponse;
    } catch {
      const err = (spawned.stderr ?? '').trim() || `文件宿主退出码 ${spawned.status ?? 'null'}`;
      throw new WorkspaceAccessError('path_denied', err.slice(0, 240));
    }
    if (!parsed.ok) {
      throw new WorkspaceAccessError(
        parsed.code ?? 'path_denied',
        parsed.message ?? '文件宿主拒绝'
      );
    }
    return parsed;
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
}

export { IsolationPolicyError };
