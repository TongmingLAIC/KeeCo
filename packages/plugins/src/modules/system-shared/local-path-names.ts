import { lstat, opendir, realpath } from 'node:fs/promises';
import { join, sep } from 'node:path';
import { localPathQuery, type LocalPathQuery } from '../../libraries/desktop/path-query.js';

const skip = new Set(['node_modules', 'Library', 'AppData', '$RECYCLE.BIN']);

/** Enumerate names only, breadth first. Both roots are supplied by the desktop host. */
export async function searchLocalPathNames(
  home: string,
  data: string,
  input: LocalPathQuery,
  signal: AbortSignal
) {
  const query = localPathQuery.parse(input);
  const needle = query.name.toLowerCase();
  const root = await realpath(home);
  const privateRoot = await realpath(data);
  const pending = [root];
  const matches: { path: string; kind: 'file' | 'directory' }[] = [];
  let partial = false;
  let seen = 0;
  let cursor = 0;
  const deadline = Date.now() + 4000;
  while (cursor < pending.length) {
    signal.throwIfAborted();
    if (Date.now() >= deadline || seen >= 60000 || matches.length >= 40) {
      partial = true;
      break;
    }
    const dir = pending[cursor++]!;
    try {
      if ((await realpath(dir)) !== dir || dir === privateRoot || dir.startsWith(privateRoot + sep))
        continue;
      const entries = await opendir(dir);
      for await (const entry of entries) {
        signal.throwIfAborted();
        if (++seen > 60000 || matches.length >= 40 || Date.now() >= deadline) {
          partial = true;
          break;
        }
        if (entry.name.startsWith('.') || entry.name.endsWith('.app') || skip.has(entry.name))
          continue;
        const path = join(dir, entry.name);
        if (path === privateRoot || entry.isSymbolicLink()) continue;
        const kind = entry.isDirectory() ? 'directory' : entry.isFile() ? 'file' : undefined;
        if (!kind) continue;
        if (kind === 'directory') {
          if (pending.length < 2048) pending.push(path);
          else partial = true;
        }
        if ((!query.kind || query.kind === kind) && entry.name.toLowerCase().includes(needle)) {
          if ((await realpath(path)) === path && !(await lstat(path)).isSymbolicLink())
            matches.push({ path, kind });
        }
      }
    } catch (error) {
      signal.throwIfAborted();
      if (dir === root) throw error;
      partial = true;
    }
  }
  signal.throwIfAborted();
  return {
    matches,
    partial,
    scope: 'visible names under the desktop user home, excluding private and system locations'
  };
}
