import { constants } from 'node:fs';
import { lstat, open, readdir, realpath } from 'node:fs/promises';
import { join } from 'node:path';
import {
  PROJECT_FILE_MAX_BYTES,
  PROJECT_FILE_MAX_FILES,
  PROJECT_FILE_MAX_TOTAL_BYTES,
  ProjectError,
  requirePath,
  validateProjectRootTransfer,
  type ProjectTreeTransfer
} from '@keeco/session';
import { reservedWorkspacePath } from './project-workspace-paths.js';

/** Only runs after the download executor has exited, inside an unpublished,
 * host-owned directory. Never follow repository links or silently omit data. */
export async function readRepositoryCloneImport(directory: string, signal: AbortSignal) {
  const root = await lstat(directory);
  if (!root.isDirectory() || (await realpath(directory)) !== directory)
    throw new ProjectError('project_conflict', '克隆目标目录已变化。');
  const changed = () =>
    new ProjectError('project_conflict', '克隆内容已变化，未创建项目；下载内容已保留。');
  const snapshot: ProjectTreeTransfer = {
    source: 'repository',
    nodes: [{ path: 'repository', kind: 'directory', mode: root.mode & 0o777 }]
  };
  let files = 0,
    bytes = 0;
  const walk = async (relative: string): Promise<void> => {
    signal.throwIfAborted();
    const absolute = relative ? join(directory, relative) : directory;
    const before = await lstat(absolute);
    if (!before.isDirectory() || (await realpath(absolute)) !== absolute) throw changed();
    for (const name of (await readdir(absolute)).sort()) {
      signal.throwIfAborted();
      // Git's own object database is retained on disk, outside the project file catalog.
      if (!relative && name === '.git') continue;
      const path = relative ? `${relative}/${name}` : name;
      requirePath(path);
      if (reservedWorkspacePath(path) || name === '.gitmodules')
        throw new ProjectError(
          'project_file_invalid_path',
          `当前项目文件系统无法完整管理 ${path}，未创建项目；下载内容已保留。`
        );
      if (snapshot.nodes.length >= 10_000)
        throw new ProjectError('project_file_quota', '仓库条目超过项目导入上限；下载内容已保留。');
      const target = join(absolute, name),
        info = await lstat(target);
      if (info.isSymbolicLink() || (!info.isDirectory() && (!info.isFile() || info.nlink !== 1)))
        throw new ProjectError(
          'project_file_invalid_path',
          `当前项目文件系统无法导入链接或特殊文件 ${path}；下载内容已保留。`
        );
      if (info.isDirectory()) {
        snapshot.nodes.push({
          path: `repository/${path}`,
          kind: 'directory',
          mode: info.mode & 0o777
        });
        await walk(path);
      } else {
        if (info.size > PROJECT_FILE_MAX_BYTES)
          throw new ProjectError(
            'project_file_too_large',
            `文件 ${path} 超过 1 MiB 导入上限；下载内容已保留。`
          );
        if (++files > PROJECT_FILE_MAX_FILES || (bytes += info.size) > PROJECT_FILE_MAX_TOTAL_BYTES)
          throw new ProjectError(
            'project_file_quota',
            '仓库超过 2000 文件 / 32 MiB 导入上限；下载内容已保留。'
          );
        const file = await open(target, constants.O_RDONLY | constants.O_NOFOLLOW);
        try {
          const opened = await file.stat();
          if (
            !opened.isFile() ||
            opened.dev !== info.dev ||
            opened.ino !== info.ino ||
            opened.size !== info.size
          )
            throw changed();
          // Fixed-size reads remain bounded even if an unexpected writer grows the file.
          const content = Buffer.alloc(info.size + 1);
          let count = 0;
          while (count < content.length) {
            signal.throwIfAborted();
            const read = await file.read(content, count, content.length - count, count);
            if (!read.bytesRead) break;
            count += read.bytesRead;
          }
          const after = await file.stat(),
            current = await lstat(target);
          if (
            count !== info.size ||
            after.size !== info.size ||
            after.mtimeMs !== info.mtimeMs ||
            after.ctimeMs !== info.ctimeMs ||
            current.ino !== info.ino ||
            current.dev !== info.dev
          )
            throw changed();
          snapshot.nodes.push({
            path: `repository/${path}`,
            kind: 'file',
            mode: info.mode & 0o777,
            content: content.subarray(0, count)
          });
        } finally {
          await file.close();
        }
      }
    }
    const after = await lstat(absolute);
    if (
      before.ino !== after.ino ||
      before.dev !== after.dev ||
      before.mtimeMs !== after.mtimeMs ||
      (await realpath(absolute)) !== absolute
    )
      throw changed();
  };
  await walk('');
  const after = await lstat(directory);
  if (after.dev !== root.dev || after.ino !== root.ino) throw changed();
  validateProjectRootTransfer(snapshot);
  return snapshot;
}
