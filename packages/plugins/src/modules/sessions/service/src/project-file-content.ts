import {
  projectFilePathSchema,
  type ProjectFileRead,
  type ProjectFileLineRange,
  type ProjectFileView,
  type ProjectFileSearchHit
} from '@keeco/contracts';
import { foldedIndexOf } from './folded-index.js';
import { ProjectError, ProjectFilePreconditionError } from './project-errors.js';
/** Bounded workspace: small text files, enforced per write inside one transaction. */
export const PROJECT_FILE_MAX_BYTES = 1_048_576;
export const PROJECT_FILE_MAX_FILES = 2_000;
export const PROJECT_FILE_MAX_TOTAL_BYTES = 33_554_432;
/** Reads page like material bodies: bounded text pages, never whole-file dumps. */
const PAGE_CHARACTERS = 20_000;
const MATCHES_PER_FILE = 3;

export type ProjectFileRow = {
  path: string;
  version: number;
  content_digest: string;
  size_bytes: number;
  updated_at: Date;
  deleted_at: Date | null;
};

export function fileView(row: ProjectFileRow): ProjectFileView {
  return {
    path: row.path,
    version: Number(row.version),
    digest: row.content_digest,
    sizeBytes: Number(row.size_bytes),
    updatedAt: row.updated_at.toISOString(),
    lifecycle: row.deleted_at ? 'deleted' : 'alive'
  };
}

/** True when the bytes are printable UTF-8 text — drives is_text and the read/search text path. */
export function isTextContent(content: Buffer): boolean {
  let text: string;
  try {
    text = new TextDecoder('utf-8', { fatal: true }).decode(content);
  } catch {
    return false;
  }
  // eslint-disable-next-line no-control-regex -- binary sniffing is the point
  return !/[\u0000-\u0008\u000e-\u001f]/u.test(text);
}

export function requirePath(path: string): void {
  if (!projectFilePathSchema.safeParse(path).success)
    throw new ProjectError('project_file_invalid_path', '无效的项目文件路径。');
}

/** Normalizes a directory prefix: '' = root, otherwise a valid path plus '/'. */
export function normalizePrefix(prefix: string | undefined): string {
  if (!prefix) return '';
  let prefix_ = prefix.startsWith('/') ? prefix.slice(1) : prefix;
  if (prefix_ && !prefix_.endsWith('/')) prefix_ += '/';
  const base = prefix_.endsWith('/') ? prefix_.slice(0, -1) : prefix_;
  if (base && !projectFilePathSchema.safeParse(base).success)
    throw new ProjectError('project_file_invalid_path', '无效的目录前缀。');
  return prefix_;
}

/** Pure edit semantics: a unique anchor, or every occurrence with replaceAll. */
export function applyFileEdit(
  text: string,
  oldString: string,
  newString: string,
  replaceAll: boolean
):
  | { replacements: number; next: string }
  | { error: 'no_match' | 'ambiguous'; occurrences: number } {
  const first = oldString ? text.indexOf(oldString) : -1;
  if (first < 0) return { error: 'no_match', occurrences: 0 };
  if (!replaceAll) {
    // A single edit must also reject overlapping anchors.
    let occurrences = 1;
    for (let at = text.indexOf(oldString, first + 1); at >= 0; at = text.indexOf(oldString, at + 1))
      occurrences++;
    if (occurrences > 1) return { error: 'ambiguous', occurrences };
  }
  const parts = replaceAll ? text.split(oldString) : undefined;
  const replacements = parts ? parts.length - 1 : 1;
  // A repeated short anchor can exceed the JS string limit before the store checks quota.
  const growth = Buffer.byteLength(newString) - Buffer.byteLength(oldString);
  if (Buffer.byteLength(text) + replacements * growth > PROJECT_FILE_MAX_BYTES)
    throw new ProjectFilePreconditionError(
      '修改后文件超过 1 MiB 写入上限。',
      'project_file_too_large'
    );
  const next = parts
    ? parts.join(newString)
    : text.slice(0, first) + newString + text.slice(first + oldString.length);
  return { replacements, next };
}

/** Case-insensitive occurrences with 1-based line/column, capped per file. */
export function matchesIn(text: string, needle: string): ProjectFileSearchHit[] {
  const found: ProjectFileSearchHit[] = [];
  let at = foldedIndexOf(text, needle);
  while (at >= 0 && found.length < MATCHES_PER_FILE) {
    const line = text.slice(0, at).split('\n').length;
    const lineStart = text.lastIndexOf('\n', at - 1) + 1;
    const lineEnd = text.indexOf('\n', at);
    const lineText = text.slice(lineStart, lineEnd === -1 ? undefined : lineEnd);
    found.push({
      path: '',
      line,
      column: at - lineStart + 1,
      excerpt: lineText.trim().slice(0, 300)
    });
    at = foldedIndexOf(text, needle, at + 1);
  }
  return found;
}

export function readProjectFileContent(
  file: ProjectFileView,
  content: Buffer,
  offset: number,
  lines?: ProjectFileLineRange
): ProjectFileRead {
  let text: string;
  try {
    text = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(content);
  } catch {
    return {
      file,
      formatClass: 'binary',
      contentLength: content.length,
      note: '内容不是有效 UTF-8 文本，无法分页读取。'
    };
  }
  // eslint-disable-next-line no-control-regex -- binary sniffing is the point
  if (/[\u0000-\u0008\u000e-\u001f]/u.test(text))
    return {
      file,
      formatClass: 'binary',
      contentLength: content.length,
      note: '内容包含二进制字节，无法分页读取。'
    };
  return { file, formatClass: 'text', ...projectTextWindow(text, offset, lines) };
}

export function projectTextWindow(text: string, offset: number, lines?: ProjectFileLineRange) {
  let at = Math.max(0, Math.min(offset, text.length));
  let end = Math.min(text.length, at + PAGE_CHARACTERS);
  let linesRead = 0;
  if (lines) {
    at = 0;
    for (let line = 1; line < lines.start && at < text.length; line++) {
      const newline = text.indexOf('\n', at);
      at = newline < 0 ? text.length : newline + 1;
    }
    const limit = Math.min(text.length, at + PAGE_CHARACTERS);
    end = at;
    while (linesRead < lines.count && end < limit) {
      linesRead++;
      const newline = text.indexOf('\n', end);
      end = newline < 0 ? limit : Math.min(newline + 1, limit);
    }
  }
  return {
    ...(lines && linesRead > 0
      ? { lineRange: { start: lines.start, end: lines.start + linesRead - 1 } }
      : {}),
    ...(lines && linesRead > 0 && end < text.length && text[end - 1] === '\n'
      ? { nextLine: lines.start + linesRead }
      : {}),
    offset: at,
    text: text.slice(at, end),
    totalCharacters: text.length,
    nextOffset: end < text.length ? end : null
  };
}
