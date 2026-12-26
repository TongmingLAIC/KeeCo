import { mkdir, open, readFile, rename, rm, readdir } from 'node:fs/promises';
import { randomBytes } from 'node:crypto';
import { dirname, join, resolve } from 'node:path';
import { syncDirectory } from './durable-fs.js';
import { assertStoreKey, ObjectStoreError, type ObjectStore } from './object-store.js';

const STAGING_SUFFIX = /\.[0-9a-f]{32}\.tmp$/;

/** Private host-owned directory. Publish complete files with an atomic rename. */
export class FsObjectStore implements ObjectStore {
  private readonly root: string;
  constructor(directory: string) {
    this.root = resolve(directory);
  }
  private path(key: string): string {
    assertStoreKey(key);
    if (key.endsWith('/') || key.includes('\\')) {
      throw new ObjectStoreError(`Invalid object key: ${JSON.stringify(key)}`, 'invalid_key');
    }
    return join(this.root, key);
  }
  async put(key: string, body: Buffer): Promise<void> {
    const target = this.path(key);
    await mkdir(dirname(target), { recursive: true, mode: 0o700 });
    const temporary = `${target}.${randomBytes(16).toString('hex')}.tmp`;
    try {
      const file = await open(temporary, 'wx', 0o600);
      try {
        await file.writeFile(body);
        await file.sync();
      } finally {
        await file.close();
      }
      await rename(temporary, target);
      await syncDirectory(dirname(target));
    } finally {
      await rm(temporary, { force: true });
    }
  }
  async get(key: string): Promise<Buffer | null> {
    try {
      return await readFile(this.path(key));
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code === 'ENOENT' || code === 'EISDIR' || code === 'ENOTDIR') return null;
      throw error;
    }
  }
  async delete(key: string): Promise<void> {
    try {
      await rm(this.path(key), { force: true });
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code === 'EISDIR' || code === 'ERR_FS_EISDIR' || code === 'ENOTDIR') return;
      throw error;
    }
  }
  async list(prefix: string): Promise<string[]> {
    if (prefix !== '') {
      assertStoreKey(prefix);
      if (prefix.includes('\\')) throw new Error('invalid_object_key');
    }
    const slash = prefix.lastIndexOf('/');
    const startDir = slash >= 0 ? prefix.slice(0, slash) : '';
    const keys: string[] = [];
    const visit = async (relative: string): Promise<void> => {
      let entries;
      try {
        entries = await readdir(join(this.root, relative), { withFileTypes: true });
      } catch (error) {
        const code = (error as NodeJS.ErrnoException).code;
        if (code === 'ENOENT' || code === 'ENOTDIR') return;
        throw error;
      }
      for (const entry of entries) {
        const key = relative ? `${relative}/${entry.name}` : entry.name;
        if (entry.isDirectory()) {
          if (prefix === '' || `${key}/`.startsWith(prefix) || prefix.startsWith(`${key}/`)) {
            await visit(key);
          }
        } else if (entry.isFile() && key.startsWith(prefix) && !STAGING_SUFFIX.test(entry.name))
          keys.push(key);
      }
    };
    await visit(startDir);
    return keys.sort();
  }
}
