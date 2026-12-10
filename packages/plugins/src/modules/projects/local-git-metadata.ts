import { constants } from 'node:fs';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { createHash } from 'node:crypto';
import { lstat, open, realpath } from 'node:fs/promises';
import { basename, dirname, join, resolve, sep } from 'node:path';
import { ProjectError } from '../sessions/index.js';

/** Git reads this as an empty hooks directory and an empty global configuration. */
export const gitNullDevice = process.platform === 'win32' ? 'NUL' : '/dev/null';

const invalid = () =>
  new ProjectError(
    'project_unavailable',
    'Git 元数据不可用或工作树关联已变化，请检查仓库和原项目文件夹。'
  );

async function metadataFile(path: string, limit: number) {
  const file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW);
  try {
    const stat = await file.stat();
    if (!stat.isFile() || stat.nlink !== 1 || stat.size > limit) throw invalid();
    const buffer = Buffer.alloc(limit + 1);
    let size = 0;
    while (size < buffer.length) {
      const read = await file.read(buffer, size, buffer.length - size, size);
      if (!read.bytesRead) break;
      size += read.bytesRead;
    }
    if (size > limit) throw invalid();
    return buffer.subarray(0, size).toString('utf8');
  } finally {
    await file.close();
  }
}

/** Resolve only an owned repository or a worktree with reciprocal Git metadata. */
export async function localGitMetadata(
  root: string,
  validateRepositoryRoot: (
    path: string
  ) => Promise<{ path: string; device: string; inode: string }>,
  readSubmoduleIndex = false
) {
  const marker = join(root, '.git');
  let markerStat;
  try {
    markerStat = await lstat(marker);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
    throw error;
  }
  if (markerStat.isSymbolicLink()) throw invalid();
  let gitDir = marker,
    commonDir = marker;
  const facts: unknown[] = [[markerStat.dev, markerStat.ino]];
  if (markerStat.isFile()) {
    const pointer = await metadataFile(marker, 4096);
    const match = /^gitdir: ([^\r\n]+)\r?\n?$/.exec(pointer);
    if (!match) throw invalid();
    gitDir = resolve(root, match[1]!);
    const modules = sep + '.git' + sep + 'modules' + sep;
    const moduleIndex = gitDir.indexOf(modules);
    if (
      readSubmoduleIndex &&
      moduleIndex > 0 &&
      root.startsWith(gitDir.slice(0, moduleIndex) + sep)
    ) {
      // Only the ignore scan may read a submodule index. Verify both the
      // superproject location and the submodule's backlink to the chosen root.
      const parent = gitDir.slice(0, moduleIndex);
      facts.push(await validateRepositoryRoot(parent), pointer);
      if ((await realpath(gitDir)) !== gitDir || !(await lstat(gitDir)).isDirectory())
        throw invalid();
      const redirects = await lstat(join(gitDir, 'commondir')).catch((e) => {
        if ((e as NodeJS.ErrnoException).code !== 'ENOENT') throw e;
        return null;
      });
      if (redirects) throw invalid();
      commonDir = gitDir;
      const configPath = join(gitDir, 'config');
      await metadataFile(configPath, 65_536);
      const backlink = await promisify(execFile)(
        'git',
        ['config', '--file', configPath, '--no-includes', '--null', '--get', 'core.worktree'],
        { timeout: 5000, maxBuffer: 4096 }
      );
      if (resolve(gitDir, backlink.stdout.replace(/\0$/, '')) !== root) throw invalid();
      const stat = await lstat(gitDir);
      facts.push([gitDir, stat.dev, stat.ino]);
    } else {
      if (basename(dirname(gitDir)) !== 'worktrees') throw invalid();
      commonDir = dirname(dirname(gitDir));
      if (basename(commonDir) !== '.git') throw invalid();
      facts.push(await validateRepositoryRoot(dirname(commonDir)), pointer);
      for (const directory of [commonDir, dirname(gitDir), gitDir]) {
        const stat = await lstat(directory);
        if (
          !stat.isDirectory() ||
          stat.isSymbolicLink() ||
          (await realpath(directory)) !== directory
        )
          throw invalid();
        facts.push([directory, stat.dev, stat.ino]);
      }
      const common = await metadataFile(join(gitDir, 'commondir'), 4096);
      const backlink = await metadataFile(join(gitDir, 'gitdir'), 4096);
      if (
        resolve(gitDir, common.trim()) !== commonDir ||
        resolve(gitDir, backlink.trim()) !== marker
      )
        throw invalid();
      facts.push(common, backlink);
    }
  } else if (!markerStat.isDirectory()) throw invalid();
  const config = await metadataFile(join(commonDir, 'config'), 65_536);
  facts.push(config);
  return {
    gitDir,
    commonDir,
    identity: createHash('sha256').update(JSON.stringify(facts)).digest('hex')
  };
}
