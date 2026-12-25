import { constants } from 'node:fs';
import { mkdir, open, readdir, realpath } from 'node:fs/promises';
import { join } from 'node:path';
import { pluginPackagePathSchema } from '@keeco/contracts';
import type { ProjectFile } from './problems.js';

const MAX_FILES = 4_000;
const MAX_BYTES = 32 * 1024 * 1024;
export const readBudget = () => ({ entries: MAX_FILES, remaining: MAX_BYTES });

export async function verifyPath(path: string) {
  if ((await realpath(path)) !== path) throw new Error('项目文件夹中存在指向其他位置的链接。');
}

export async function readPlainFile(path: string, limit: number) {
  const handle = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const stat = await handle.stat();
    if (!stat.isFile() || stat.nlink !== 1) throw new Error('只支持读取普通项目文件。');
    if (stat.size > limit) throw new Error('能力项目内容超过大小限制。');
    await verifyPath(path);
    const bytes = Buffer.alloc(stat.size);
    let offset = 0;
    while (offset < bytes.length) {
      const { bytesRead } = await handle.read(bytes, offset, bytes.length - offset);
      if (!bytesRead) throw new Error('读取期间文件已更改。');
      offset += bytesRead;
    }
    const current = await handle.stat();
    if (current.size !== stat.size || current.ctimeMs !== stat.ctimeMs)
      throw new Error('读取期间文件已更改。');
    return bytes;
  } finally {
    await handle.close();
  }
}

export async function readFolder(directory: string, budget: ReturnType<typeof readBudget>) {
  const files: ProjectFile[] = [];
  const walk = async (relative: string): Promise<void> => {
    await verifyPath(join(directory, relative));
    const entries = await readdir(join(directory, relative), { withFileTypes: true });
    for (const entry of entries.sort((a, b) => (a.name < b.name ? -1 : 1))) {
      const path = relative ? `${relative}/${entry.name}` : entry.name;
      if (entry.name.startsWith('.') || entry.name === 'node_modules') continue;
      if (--budget.entries < 0) throw new Error('能力项目超过 4000 个文件或目录。');
      if (entry.isDirectory()) await walk(path);
      else if (entry.isFile()) {
        const content = await readPlainFile(join(directory, path), budget.remaining);
        budget.remaining -= content.byteLength;
        files.push({ path, content });
      }
    }
  };
  await walk('');
  return files;
}

export async function writeTarget(root: string, path: string) {
  const parts = pluginPackagePathSchema.parse(path).split('/');
  let directory = root;
  for (const part of parts.slice(0, -1)) {
    directory = join(directory, part);
    await mkdir(directory).catch((cause: NodeJS.ErrnoException) => {
      if (cause.code !== 'EEXIST') throw cause;
    });
    await verifyPath(directory);
  }
  return join(root, path);
}
