/**
 * Seatbelt-confined workspace file helper. Spawned by WorkspaceFileService;
 * never imported into the gateway process. Speaks one JSON request on stdin
 * and one JSON response on stdout.
 */
import {
  closeSync,
  constants,
  fsyncSync,
  fstatSync,
  lstatSync,
  mkdirSync,
  openSync,
  readFileSync,
  readSync,
  renameSync,
  unlinkSync,
  writeSync
} from 'node:fs';
import { randomUUID } from 'node:crypto';
import { dirname, join, sep } from 'node:path';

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

class WorkspaceAccessError extends Error {
  readonly code: string;
  constructor(code: string, message: string) {
    super(`${code}: ${message}`);
    this.name = 'WorkspaceAccessError';
    this.code = code;
  }
}

function isInside(root: string, path: string): boolean {
  return path === root || path.startsWith(root.endsWith(sep) ? root : `${root}${sep}`);
}

function walkUnfollowed(absolute: string, lastMayMissing: boolean): string {
  if (!absolute.startsWith(sep)) {
    throw new WorkspaceAccessError('path_denied', 'POSIX 上的工作区路径必须是绝对路径');
  }
  const parts = absolute.split(sep).filter((part) => part.length > 0 && part !== '.');
  if (parts.includes('..')) {
    throw new WorkspaceAccessError('path_denied', '包含检查后不再解析父级路径段');
  }
  const normalized = parts.length === 0 ? sep : `${sep}${parts.join(sep)}`;
  let current: string = sep;
  for (let index = 0; index < parts.length; index += 1) {
    const part = parts[index]!;
    current = current === sep ? `${sep}${part}` : join(current, part);
    const last = index === parts.length - 1;
    let stat;
    try {
      stat = lstatSync(current);
    } catch (error) {
      if (lastMayMissing && (error as NodeJS.ErrnoException).code === 'ENOENT') return normalized;
      throw new WorkspaceAccessError('path_denied', `路径不存在：${current}`);
    }
    if (stat.isSymbolicLink()) {
      throw new WorkspaceAccessError('symlink_denied', `拒绝符号链接：${current}`);
    }
    if (!last && !stat.isDirectory()) {
      throw new WorkspaceAccessError('path_denied', `不是目录：${current}`);
    }
  }
  return current;
}

const MAX_LINE_RANGE = 10_000;

function requirePositiveInteger(value: unknown, name: string): number {
  if (typeof value !== 'number' || !Number.isInteger(value) || value < 1) {
    throw new WorkspaceAccessError('invalid_args', `${name} 必须是正整数`);
  }
  return value;
}

/**
 * Whole-file bytes → validated UTF-8 text. Fatal decoding: an invalid or
 * truncated sequence is `encoding_invalid`, never a silent U+FFFD.
 */
function decodeUtf8Strict(bytes: Buffer): string {
  try {
    return new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes);
  } catch {
    throw new WorkspaceAccessError('encoding_invalid', '文件不是有效的 UTF-8；不会返回部分码点');
  }
}

/**
 * 1-based inclusive line window over the full (already bounded) text. Lines
 * are split on LF only, so multi-byte code points are never cut; a CR before
 * the LF stays with its line.
 */
function sliceLines(
  content: string,
  lineStart: number | undefined,
  lineEnd: number | undefined
): { text: string; lineCount: number; start: number; end: number } | null {
  if (lineStart === undefined && lineEnd === undefined) return null;
  const start = lineStart === undefined ? 1 : requirePositiveInteger(lineStart, 'lineStart');
  const requestedEnd =
    lineEnd === undefined ? start + MAX_LINE_RANGE - 1 : requirePositiveInteger(lineEnd, 'lineEnd');
  if (requestedEnd < start) {
    throw new WorkspaceAccessError('invalid_args', '行范围结束不能早于开始');
  }
  if (requestedEnd - start + 1 > MAX_LINE_RANGE) {
    throw new WorkspaceAccessError('invalid_args', `行范围最多覆盖 ${MAX_LINE_RANGE} 行`);
  }
  const lines = content.split('\n');
  // A trailing LF does not open an extra empty line.
  const lineCount = content.endsWith('\n') ? lines.length - 1 : lines.length;
  if (start > Math.max(lineCount, 1)) {
    throw new WorkspaceAccessError(
      'line_range_out_of_bounds',
      `lineStart ${start} 超过最后一行（${lineCount}）`
    );
  }
  const end = Math.min(requestedEnd, lineCount);
  return { text: lines.slice(start - 1, end).join('\n'), lineCount, start, end };
}

function requireNonNegativeInteger(value: number, name: string): number {
  if (!Number.isInteger(value) || value < 0) {
    throw new WorkspaceAccessError('invalid_args', `${name} 必须是非负整数`);
  }
  return value;
}

function readBounded(fd: number, maxReadBytes: number): Buffer {
  const budget = requireNonNegativeInteger(maxReadBytes, 'maxReadBytes');
  const cap = budget + 1;
  const chunks: Buffer[] = [];
  let total = 0;
  const tmp = Buffer.alloc(Math.min(65_536, Math.max(1, cap)));
  while (total < cap) {
    const n = readSync(fd, tmp, 0, Math.min(tmp.length, cap - total), null);
    if (n === 0) break;
    chunks.push(Buffer.from(tmp.subarray(0, n)));
    total += n;
  }
  if (total > budget) {
    throw new WorkspaceAccessError('too_large', `文件超过 maxReadBytes=${budget}`);
  }
  return Buffer.concat(chunks, total);
}

function noFollowFlag(): number {
  if ('O_NOFOLLOW' in constants && typeof constants.O_NOFOLLOW === 'number')
    return constants.O_NOFOLLOW;
  throw new WorkspaceAccessError('platform_unsupported', '工作区写入需要 O_NOFOLLOW');
}

function openNoFollow(path: string, flags: number): number {
  return openSync(path, flags | noFollowFlag());
}

function hostRead(request: HostRequest): {
  ok: true;
  content: string;
  bytes: number;
  path: string;
  lineCount?: number;
  lineStart?: number;
  lineEnd?: number;
} {
  const walked = walkUnfollowed(request.path, false);
  const root = request.roots.find((item) => isInside(item, walked));
  if (!root) {
    throw new WorkspaceAccessError('path_denied', `${walked} 超出授权根目录`);
  }
  const fd = openNoFollow(walked, constants.O_RDONLY);
  try {
    const stat = fstatSync(fd);
    if (!stat.isFile()) {
      throw new WorkspaceAccessError('path_denied', '工作区读取仅限普通文件');
    }
    const raw = decodeUtf8Strict(readBounded(fd, request.maxReadBytes));
    const ranged = sliceLines(raw, request.lineStart, request.lineEnd);
    if (!ranged) {
      return { ok: true, content: raw, bytes: Buffer.byteLength(raw), path: walked };
    }
    return {
      ok: true,
      content: ranged.text,
      bytes: Buffer.byteLength(ranged.text),
      path: walked,
      lineCount: ranged.lineCount,
      lineStart: ranged.start,
      lineEnd: ranged.end
    };
  } finally {
    closeSync(fd);
  }
}

function hostWrite(request: HostRequest): { ok: true; path: string; bytes: number } {
  const walked = walkUnfollowed(request.path, true);
  const root = request.writeRoots.find((item) => isInside(item, walked));
  if (!root) {
    throw new WorkspaceAccessError('path_denied', `${walked} 超出授权根目录`);
  }
  const bytes = Buffer.byteLength(request.content ?? '', 'utf8');
  if (bytes > requireNonNegativeInteger(request.maxWriteBytes, 'maxWriteBytes')) {
    throw new WorkspaceAccessError('too_large', `写入超过 maxWriteBytes=${request.maxWriteBytes}`);
  }
  const dir = dirname(walked);
  walkUnfollowed(dir, true);
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  // Re-walk after mkdir: an ancestor swapped for a symlink in between is
  // refused here, and the Seatbelt write allowlist refuses it at the OS too.
  walkUnfollowed(dir, false);
  const temp = join(dir, `.keeco-write-${randomUUID()}`);
  const fd = openSync(
    temp,
    constants.O_CREAT | constants.O_EXCL | constants.O_WRONLY | noFollowFlag(),
    0o600
  );
  try {
    writeSync(fd, request.content ?? '', 0, 'utf8');
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
  try {
    renameSync(temp, walked);
  } catch (error) {
    try {
      unlinkSync(temp);
    } catch {
      // Best-effort temp cleanup.
    }
    throw error;
  }
  return { ok: true, path: walked, bytes };
}

const raw = readFileSync(0, 'utf8');
const request = JSON.parse(raw) as HostRequest;
try {
  const result = request.op === 'write' ? hostWrite(request) : hostRead(request);
  process.stdout.write(`${JSON.stringify(result)}\n`);
} catch (error) {
  const code = error instanceof WorkspaceAccessError ? error.code : 'path_denied';
  const message = error instanceof Error ? error.message : 'file host failed';
  process.stdout.write(`${JSON.stringify({ ok: false, code, message })}\n`);
}
