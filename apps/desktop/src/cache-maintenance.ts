import { lstat, readdir } from 'node:fs/promises';
import { join } from 'node:path';

export const HTTP_CACHE_BUDGET = 256 * 1024 * 1024;
export const CODE_CACHE_BUDGET = 64 * 1024 * 1024;
export interface CachePort {
  getCacheSize(): Promise<number>;
  clearCache(): Promise<void>;
  clearCodeCaches(options: Record<string, never>): Promise<void>;
}
export interface CacheSnapshot {
  httpBytes: number;
  codeBytes: number | null;
  httpBudget: number;
  codeBudget: number;
}

/** Metadata only; no symlink traversal and no scan of cookies, IndexedDB or user files. */
async function codeCacheSize(directory: string): Promise<number | null> {
  const pending = [directory];
  const deadline = Date.now() + 1000;
  let bytes = 0,
    count = 0;
  try {
    while (pending.length) {
      if (++count > 10_000 || Date.now() > deadline) return null;
      const path = pending.pop()!;
      const entry = await lstat(path);
      if (entry.isSymbolicLink()) return null;
      if (entry.isFile()) bytes += entry.size;
      else if (entry.isDirectory()) {
        const entries = await readdir(path);
        if (count + pending.length + entries.length > 10_000) return null;
        for (const name of entries) pending.push(join(path, name));
      }
    }
    return bytes;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'ENOENT' ? 0 : null;
  }
}

export class DesktopCacheMaintenance {
  private pending: Promise<CacheSnapshot> | undefined;
  private clearing: Promise<CacheSnapshot> | undefined;
  private sample: CacheSnapshot | undefined;
  private sampledAt = 0;
  constructor(
    private readonly port: CachePort,
    private readonly codeDirectory: string
  ) {}
  read(force = false): Promise<CacheSnapshot> {
    if (this.pending) return this.pending;
    if (!force && this.sample && Date.now() - this.sampledAt < 60_000)
      return Promise.resolve(this.sample);
    return this.exclusive(async () => this.measure());
  }
  clear(): Promise<CacheSnapshot> {
    if (this.clearing) return this.clearing;
    this.clearing = this.afterPending(async () => {
      this.sample = undefined;
      // These APIs remove regenerable caches only; never clearStorageData.
      await this.port.clearCache();
      await this.port.clearCodeCaches({});
      return this.measure();
    }).finally(() => {
      this.clearing = undefined;
    });
    return this.clearing;
  }
  enforce(): Promise<CacheSnapshot> {
    return this.afterPending(async () => {
      const before = await this.measure();
      if (
        before.httpBytes <= HTTP_CACHE_BUDGET &&
        (before.codeBytes === null || before.codeBytes <= CODE_CACHE_BUDGET)
      )
        return before;
      if (before.httpBytes > HTTP_CACHE_BUDGET) await this.port.clearCache();
      if (before.codeBytes !== null && before.codeBytes > CODE_CACHE_BUDGET)
        await this.port.clearCodeCaches({});
      return this.measure();
    });
  }
  private async measure(): Promise<CacheSnapshot> {
    const [httpBytes, codeBytes] = await Promise.all([
      this.port.getCacheSize(),
      codeCacheSize(this.codeDirectory)
    ]);
    this.sample = {
      httpBytes,
      codeBytes,
      httpBudget: HTTP_CACHE_BUDGET,
      codeBudget: CODE_CACHE_BUDGET
    };
    this.sampledAt = Date.now();
    return this.sample;
  }
  private afterPending(work: () => Promise<CacheSnapshot>): Promise<CacheSnapshot> {
    const before = this.pending;
    return this.exclusive(async () => {
      await before?.catch(() => undefined);
      return work();
    });
  }
  private exclusive(work: () => Promise<CacheSnapshot>): Promise<CacheSnapshot> {
    const promise = work().finally(() => {
      if (this.pending === promise) this.pending = undefined;
    });
    this.pending = promise;
    return promise;
  }
}
