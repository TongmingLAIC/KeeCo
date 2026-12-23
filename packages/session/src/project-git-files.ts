import { constants } from 'node:fs';
import { lstat, open } from 'node:fs/promises';
import { ProjectError } from './projects-pg.js';
const missing = (error: unknown) => (error as NodeJS.ErrnoException).code === 'ENOENT';
const changed = () => new ProjectError('project_conflict', 'Git 文件已变化，请刷新后重试。');
const unavailable = () => new ProjectError('project_unavailable', 'Git 文件不可读取或超出限制。');

/** Bounded no-follow read; callers validate ancestors and the repository authority. */
export async function readGitBytes(path: string, limit: number): Promise<Buffer | null> {
  let file;
  try {
    const before = await lstat(path);
    if (!before.isFile() || before.isSymbolicLink() || before.nlink !== 1 || before.size > limit)
      throw unavailable();
    file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW);
    const opened = await file.stat();
    if (opened.dev !== before.dev || opened.ino !== before.ino) throw changed();
    const buffer = Buffer.alloc(limit + 1);
    let length = 0;
    while (length < buffer.length) {
      const result = await file.read(buffer, length, buffer.length - length, length);
      if (!result.bytesRead) break;
      length += result.bytesRead;
    }
    const after = await lstat(path);
    if (length > limit) throw unavailable();
    if (
      after.dev !== opened.dev ||
      after.ino !== opened.ino ||
      after.size !== length ||
      after.mtimeMs !== opened.mtimeMs
    )
      throw changed();
    return Buffer.from(buffer.subarray(0, length));
  } catch (error) {
    if (missing(error)) return null;
    throw error;
  } finally {
    await file?.close();
  }
}
