import { createHash } from 'node:crypto';
import { constants } from 'node:fs';
import {
  lstat,
  mkdir,
  mkdtemp,
  open,
  opendir,
  realpath,
  rename,
  rm,
  writeFile
} from 'node:fs/promises';
import { dirname, join, resolve, sep } from 'node:path';
import { validPackagePath } from '@keeco/imports';

export type SkillSnapshot = { files: { path: string; base64: string }[] };

export class IntegrationFailure extends Error {
  constructor(
    message: string,
    readonly status = 409
  ) {
    super(message);
  }
}
export const missing = (error: unknown) => (error as NodeJS.ErrnoException)?.code === 'ENOENT';
export function fingerprint(value: string) {
  return createHash('sha256').update(value).digest('hex');
}
export function inventoryDigest(upload: SkillSnapshot) {
  return fingerprint(
    JSON.stringify(
      upload.files
        .map((f) => [f.path, fingerprint(f.base64)])
        .sort(([a], [b]) => (a! < b! ? -1 : a! > b! ? 1 : 0))
    )
  );
}

/** Keep directory selection host-owned and refuse changes of identity or nested links during import. */
export async function skillSnapshot(directory: string): Promise<SkillSnapshot> {
  const root = await realpath(directory);
  const files: SkillSnapshot['files'] = [];
  let bytes = 0,
    count = 0;
  const visit = async (current: string, depth: number) => {
    if (depth > 24 || (await realpath(current)) !== current)
      throw new IntegrationFailure('技能目录发生变化，请重新扫描。');
    const directory = await opendir(current);
    for await (const entry of directory) {
      const path = join(current, entry.name);
      const relative = path
        .slice(root.length + 1)
        .split(sep)
        .join('/');
      if (++count > 4095 || !validPackagePath(relative))
        throw new IntegrationFailure('技能目录过大或含有无法导入的路径。');
      if (entry.isDirectory()) {
        await visit(path, depth + 1);
        continue;
      }
      if (!entry.isFile() || (await realpath(path)) !== path)
        throw new IntegrationFailure('技能包内含符号链接或特殊文件，请检查后重试。');
      const handle = await open(
        path,
        constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK
      );
      try {
        const before = await handle.stat();
        if (
          !before.isFile() ||
          bytes + before.size > 63 * 1024 * 1024 ||
          (await realpath(path)) !== path
        )
          throw new IntegrationFailure('技能文件发生变化或超过安装包大小限制。');
        const content = Buffer.alloc(before.size);
        let offset = 0;
        while (offset < content.length) {
          const read = await handle.read(content, offset, content.length - offset, offset);
          if (!read.bytesRead) throw new IntegrationFailure('技能文件已更改，请重新扫描。');
          offset += read.bytesRead;
        }
        const after = await lstat(path);
        if (
          after.dev !== before.dev ||
          after.ino !== before.ino ||
          after.ctimeMs !== before.ctimeMs ||
          (await realpath(path)) !== path
        )
          throw new IntegrationFailure('技能文件已更改，请重新扫描。');
        bytes += content.length;
        files.push({ path: relative, base64: content.toString('base64') });
      } finally {
        await handle.close();
      }
    }
  };
  await visit(root, 0);
  if ((await realpath(directory)) !== root)
    throw new IntegrationFailure('技能目录已更改，请重新扫描。');
  return { files };
}

/** Create only real directories under a trusted root, never follow substituted ancestors. */
export async function realDirectory(base: string, ...parts: string[]) {
  let current = await realpath(base);
  for (const part of parts) {
    current = join(current, part);
    try {
      await mkdir(current, { mode: 0o700 });
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== 'EEXIST') throw e;
    }
    if ((await realpath(current)) !== current || !(await lstat(current)).isDirectory())
      throw new IntegrationFailure('安装目录已被替换，请检查目录后重试。');
  }
  return current;
}

export async function materialize(parent: string, name: string, upload: SkillSnapshot) {
  const target = join(parent, name);
  try {
    if (
      (await realpath(target)) !== target ||
      inventoryDigest(await skillSnapshot(target)) !== inventoryDigest(upload)
    )
      throw new IntegrationFailure('KeeCo 导出的技能副本已被修改，请检查文件。');
    return target;
  } catch (e) {
    if (!missing(e)) throw e;
  }
  const staging = await mkdtemp(join(parent, '.preparing-'));
  try {
    for (const file of upload.files) {
      if (!validPackagePath(file.path)) throw new IntegrationFailure('技能文件路径无效。');
      const path = resolve(staging, file.path);
      if (!path.startsWith(staging + sep)) throw new IntegrationFailure('技能文件路径无效。');
      await mkdir(dirname(path), { recursive: true, mode: 0o700 });
      await writeFile(path, Buffer.from(file.base64, 'base64'), {
        flag: 'wx',
        mode: file.path.startsWith('scripts/') ? 0o700 : 0o600
      });
    }
    await rename(staging, target);
    return target;
  } finally {
    await rm(staging, { recursive: true, force: true });
  }
}
