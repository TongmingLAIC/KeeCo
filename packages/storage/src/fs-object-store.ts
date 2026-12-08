import { mkdir, open, readFile, rename, rm, readdir } from 'node:fs/promises';
import { randomBytes } from 'node:crypto';
import { dirname, join, resolve } from 'node:path';
import { syncDirectory } from './durable-fs.js';
import { assertStoreKey, type ObjectStore } from './object-store.js';

/** Private host-owned directory. Publish complete files with an atomic rename. */
export class FsObjectStore implements ObjectStore {
  private readonly root: string;
  constructor(directory: string) {
    this.root = resolve(directory);
  }
  private path(key: string): string {
    assertStoreKey(key);
    if (key.includes('\\')) throw new Error('invalid_object_key');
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
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
      throw error;
    }
  }
  async delete(key: string): Promise<void> {
    await rm(this.path(key), { force: true });
  }
  async list(prefix: string): Promise<string[]> {
    const keys: string[] = [];
    const visit = async (relative: string): Promise<void> => {
      let entries;
      try {
        entries = await readdir(join(this.root, relative), { withFileTypes: true });
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === 'ENOENT') return;
        throw error;
      }
      for (const entry of entries) {
        const key = relative ? `${relative}/${entry.name}` : entry.name;
        if (entry.isDirectory()) await visit(key);
        else if (entry.isFile() && key.startsWith(prefix) && !key.endsWith('.tmp')) keys.push(key);
      }
    };
    await visit('');
    return keys.sort();
  }
}
