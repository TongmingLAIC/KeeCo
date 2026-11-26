import { Minimatch } from 'minimatch';
import {
  projectFileGlobSchema,
  projectFilePathSchema,
  type ProjectFileGlob,
  type ProjectFilePathIndex
} from '@keeco/contracts';
import { ProjectError } from './project-errors.js';
import type { ProjectFileStore } from './project-file-store.js';
import type { ProjectActor } from './project-store.js';

/** Enumerate names through the same authorized directory port as the tree, without reading bodies. */
export async function listProjectFilePaths(
  files: Pick<ProjectFileStore, 'list'>,
  actor: ProjectActor,
  projectId: string,
  signal?: AbortSignal,
  glob?: ProjectFileGlob
): Promise<ProjectFilePathIndex> {
  let matcher: Minimatch | undefined;
  let limit = 20000;
  if (glob) {
    const options = projectFileGlobSchema.parse(glob);
    const pattern = options.pattern;
    matcher = new Minimatch(pattern.includes('/') ? pattern : `**/${pattern}`, {
      platform: 'linux',
      dot: true,
      nocomment: true,
      nonegate: true,
      noext: true,
      braceExpandMax: 65
    });
    if (matcher.globSet.length > 64)
      throw new ProjectError('project_file_invalid_path', '模式展开超过 64 项，请缩小范围。');
    limit = options.limit ?? 50;
  }
  const pending = [''];
  const visited = new Set<string>();
  const paths = new Set<string>();
  const deadline = performance.now() + 5000;
  let truncated = false;
  scan: for (let cursor = 0; cursor < pending.length; cursor++) {
    signal?.throwIfAborted();
    if (visited.size >= 2000 || paths.size >= 20000 || performance.now() >= deadline) {
      truncated = true;
      break;
    }
    const prefix = pending[cursor]!;
    if (visited.has(prefix)) continue;
    visited.add(prefix);
    let after: string | undefined;
    do {
      signal?.throwIfAborted();
      if (performance.now() >= deadline) {
        truncated = true;
        break scan;
      }
      const directory = await files.list(actor, projectId, prefix, { after });
      signal?.throwIfAborted();
      truncated ||= directory.truncated && !directory.nextCursor;
      for (const entry of directory.entries) {
        if (entry.name.includes('/') || entry.name.includes('\\')) continue;
        const path = prefix ? `${prefix}/${entry.name}` : entry.name;
        if (!projectFilePathSchema.safeParse(path).success) continue;
        if (entry.kind === 'directory') {
          if (matcher && !matcher.match(path, true)) continue;
          if (pending.length < 2000) pending.push(path);
          else truncated = true;
        } else if (!matcher || matcher.match(path)) {
          if (paths.size >= limit && !paths.has(path)) {
            truncated = true;
            break scan;
          }
          paths.add(path);
        }
      }
      if (after && directory.nextCursor === after) {
        truncated = true;
        break;
      }
      after = directory.nextCursor;
    } while (after);
  }
  // Ownership/liveness may change while scanning. Recheck before publishing names.
  await files.list(actor, projectId, '', {});
  signal?.throwIfAborted();
  return { paths: [...paths].sort((a, b) => a.localeCompare(b)), truncated };
}
