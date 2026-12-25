import type { ExternalFileApproval } from '../../libraries/external-protocol.js';
export type { ExternalFileApproval } from '../../libraries/external-protocol.js';
import { createHash } from 'node:crypto';
import { lstat, readFile, realpath } from 'node:fs/promises';
import { isAbsolute, relative, resolve, sep } from 'node:path';

export type ExternalFileApprover = (
  request: ExternalFileApproval,
  signal: AbortSignal
) => Promise<boolean>;

const limit = 64 * 1024;
const digest = (value: string | null) =>
  createHash('sha256').update(JSON.stringify(value)).digest('hex');
const forbidden = new Set([
  '.git',
  '.codex',
  '.zcode',
  '.codebuddy',
  '.claude',
  '.keeco',
  '.opencode',
  '.dsh',
  '.hermes',
  '.openclaw',
  '.ssh',
  '.aws',
  '.npmrc',
  '.netrc',
  '.mcp.json',
  '.zcode.json',
  'codebuddy.json'
]);

/** No links, devices or escaping paths. Bound the exact content shown for approval. */
export async function fileSnapshot(workspace: string, file: string) {
  const root = await realpath(workspace);
  const path = resolve(root, file);
  const name = relative(root, path);
  if (!name || isAbsolute(name) || name.startsWith(`..${sep}`) || name === '..')
    throw new Error('external_agent_file_scope_denied');
  const parts = name.split(sep);
  if (parts.some((part) => forbidden.has(part.toLowerCase()) || /^\.env($|\.)/i.test(part)))
    throw new Error('external_agent_file_scope_denied');
  let current = root;
  for (const [index, part] of parts.entries()) {
    current = resolve(current, part);
    const stat = await lstat(current).catch((error: NodeJS.ErrnoException) => {
      if (error.code === 'ENOENT') return null;
      throw error;
    });
    if (!stat) break;
    if (
      stat.isSymbolicLink() ||
      (index < parts.length - 1 ? !stat.isDirectory() : !stat.isFile() || stat.nlink !== 1)
    )
      throw new Error('external_agent_file_scope_denied');
    if (index === parts.length - 1 && stat.size > limit)
      throw new Error('external_agent_file_preview_limit');
  }
  const bytes = await readFile(path).catch((error: NodeJS.ErrnoException) => {
    if (error.code === 'ENOENT') return null;
    throw error;
  });
  const content = bytes?.toString('utf8') ?? null;
  if (
    bytes &&
    (bytes.length > limit || content!.includes('\0') || !Buffer.from(content!).equals(bytes))
  )
    throw new Error('external_agent_file_preview_limit');
  return { path, relativePath: name, content, digest: digest(content) };
}

export async function prepareFilePermission(
  workspace: string,
  tool: string,
  input: Record<string, unknown>
) {
  const operation = tool.toLowerCase();
  if (!['write', 'edit'].includes(operation)) return null;
  const path = input.file_path ?? input.path;
  if (typeof path !== 'string' || !path || path.includes('\0')) return null;
  const allowed =
    operation === 'write'
      ? ['file_path', 'path', 'content']
      : ['file_path', 'path', 'old_string', 'new_string', 'replace_all'];
  if (Object.keys(input).some((key) => !allowed.includes(key))) return null;
  if (input.file_path !== undefined && input.path !== undefined) return null;
  const before = await fileSnapshot(workspace, path);
  let after: string;
  if (operation === 'write') {
    if (typeof input.content !== 'string') return null;
    after = input.content;
  } else {
    if (
      before.content === null ||
      typeof input.old_string !== 'string' ||
      !input.old_string ||
      typeof input.new_string !== 'string' ||
      (input.replace_all !== undefined && typeof input.replace_all !== 'boolean')
    )
      return null;
    const matches = before.content.split(input.old_string);
    if (matches.length < 2 || (!input.replace_all && matches.length !== 2)) return null;
    after = matches.join(input.new_string);
  }
  if (Buffer.byteLength(after) > limit || after.includes('\0')) return null;
  return {
    operation: operation as 'write' | 'edit',
    ...before,
    after,
    async unchanged() {
      const now = await fileSnapshot(workspace, path);
      return now.path === before.path && now.digest === before.digest;
    }
  };
}
