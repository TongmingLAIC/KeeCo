/**
 * M1 private-files seam (A05, design E/07).
 *
 * M1 promises local persistent data without granting a mobile shell arbitrary
 * filesystem access: `entry.ts` reports `private_files: true` and
 * `arbitraryFileSystem: false`. Until now that capability had no adapter —
 * drafts and the pending queue live in the host-provided SQLite file, and the
 * M0 read cache had no durable implementation at all, so an offline launch
 * could only show what the host had kept in memory.
 *
 * This module is that adapter, in two layers:
 *
 * - `PrivateFilesBinding` — the host contract: a FLAT directory of app-private
 *   files, one name per entry, `write` replacing atomically. Names never
 *   contain separators (the store validates them before every call), so a
 *   binding cannot be tricked into touching a path outside its directory. A
 *   native shell implements this over its app container; the Node test adapter
 *   lives under `tests/helpers/`.
 * - `createMobilePrivateFileStore` — a bounded key/value store over that
 *   binding: bounded names, bounded value size, bounded file count and total
 *   bytes. Bounds REFUSE a write with a typed outcome rather than evicting
 *   silently — the caller decides what a full store means. (The read-cache
 *   layer above DOES evict: a cache is allowed to forget, unlike the pending
 *   queue, whose whole purpose is to never lose a user's write.)
 * - `createMobilePrivateReadCache` — `MobileReadCachePort` for the M0/M1 read
 *   surface, one file per distinct read path. The path is not used as a
 *   filename: it is hashed to 16 hex characters, and the full key is stored in
 *   the envelope and verified on read, so a hash collision is a cache miss,
 *   never another page's data. Corrupt or foreign envelopes are misses and are
 *   removed; cached reads always carry the `fetchedAt` they were written with.
 *
 * Browser-safe: no `node:*`, no Electron and no DOM APIs beyond `TextEncoder`/
 * `TextDecoder`, which every supported runtime provides.
 */

import type { MobileCachedRead, MobileReadCachePort } from './pwa-shell.js';

export interface PrivateFilesBinding {
  /** Reads one file's text, or `null` when it does not exist. */
  read(name: string): Promise<string | null>;
  /** Atomically replaces one file inside the host's private directory. */
  write(name: string, contents: string): Promise<void>;
  /** Removes one file; a missing file is not an error. */
  remove(name: string): Promise<void>;
  /** Lists the flat directory's file names (no paths, no directories). */
  list(): Promise<readonly string[]>;
}

export type MobilePrivateFilesFailureCode =
  | 'mobile_private_file_invalid_name'
  | 'mobile_private_file_too_large'
  | 'mobile_private_file_store_full'
  | 'mobile_private_file_binding_invalid';

export class MobilePrivateFilesError extends Error {
  constructor(
    readonly code: MobilePrivateFilesFailureCode,
    message: string
  ) {
    super(message);
    this.name = 'MobilePrivateFilesError';
  }
}

export type MobilePrivateFileWriteOutcome =
  | { readonly ok: true; readonly name: string; readonly bytes: number }
  | {
      readonly ok: false;
      readonly reason: Exclude<
        MobilePrivateFilesFailureCode,
        'mobile_private_file_binding_invalid'
      >;
      readonly detail: string;
    };

export interface MobilePrivateFileStoreOptions {
  /** Files the store will hold (default 128). */
  readonly maxFiles?: number;
  /** Total UTF-8 bytes the store will hold (default 4 MiB). */
  readonly maxBytes?: number;
  /** One file's UTF-8 byte bound (default 1 MiB). */
  readonly maxValueBytes?: number;
}

export interface MobilePrivateFileStore {
  read(name: string): Promise<string | null>;
  write(name: string, contents: string): Promise<MobilePrivateFileWriteOutcome>;
  remove(name: string): Promise<void>;
  list(): Promise<readonly string[]>;
  usage(): Promise<{ readonly files: number; readonly bytes: number }>;
}

const DEFAULT_MAX_FILES = 128;
const DEFAULT_MAX_BYTES = 4 * 1024 * 1024;
const DEFAULT_MAX_VALUE_BYTES = 1024 * 1024;
const NAME = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/u;

const utf8Bytes = (text: string): number => new TextEncoder().encode(text).length;

const assertBindingShape = (binding: PrivateFilesBinding): void => {
  for (const method of ['read', 'write', 'remove', 'list'] as const) {
    if (typeof (binding as unknown as Record<string, unknown>)[method] !== 'function') {
      throw new MobilePrivateFilesError(
        'mobile_private_file_binding_invalid',
        `private files binding is missing ${method}()`
      );
    }
  }
};

const assertName = (name: string): string => {
  if (typeof name !== 'string' || !NAME.test(name)) {
    throw new MobilePrivateFilesError(
      'mobile_private_file_invalid_name',
      `private file names are flat, start alphanumeric and are at most 128 characters: ${String(name)}`
    );
  }
  return name;
};

/**
 * Opens a bounded store over one private directory. The binding must already
 * be restricted to an app-private location; this module cannot enforce a path,
 * only that every name it passes is flat.
 */
export function createMobilePrivateFileStore(
  binding: PrivateFilesBinding,
  options: MobilePrivateFileStoreOptions = {}
): MobilePrivateFileStore {
  assertBindingShape(binding);
  const maxFiles = options.maxFiles ?? DEFAULT_MAX_FILES;
  const maxBytes = options.maxBytes ?? DEFAULT_MAX_BYTES;
  const maxValueBytes = options.maxValueBytes ?? DEFAULT_MAX_VALUE_BYTES;
  if (!Number.isSafeInteger(maxFiles) || maxFiles < 1) {
    throw new TypeError('maxFiles 必须是正安全整数。');
  }
  if (!Number.isSafeInteger(maxBytes) || maxBytes < 1) {
    throw new TypeError('maxBytes 必须是正安全整数。');
  }
  if (!Number.isSafeInteger(maxValueBytes) || maxValueBytes < 1) {
    throw new TypeError('maxValueBytes 必须是正安全整数。');
  }

  const list = async (): Promise<readonly string[]> => {
    const names = await binding.list();
    return names.filter((name) => NAME.test(name)).sort();
  };

  const usage = async (): Promise<{ files: number; bytes: number }> => {
    const names = await list();
    let bytes = 0;
    for (const name of names) {
      const contents = await binding.read(name);
      if (contents !== null) bytes += utf8Bytes(contents);
    }
    return { files: names.length, bytes };
  };

  return {
    async read(name) {
      return binding.read(assertName(name));
    },
    async write(name, contents) {
      assertName(name);
      const bytes = utf8Bytes(contents);
      if (bytes > maxValueBytes) {
        return {
          ok: false,
          reason: 'mobile_private_file_too_large',
          detail: `${name} is ${bytes} bytes; the per-file bound is ${maxValueBytes}`
        };
      }
      const names = await list();
      const present = names.includes(name);
      if (!present && names.length >= maxFiles) {
        return {
          ok: false,
          reason: 'mobile_private_file_store_full',
          detail: `the store holds ${names.length} of ${maxFiles} files`
        };
      }
      let held = 0;
      let replaced = 0;
      for (const heldName of names) {
        const contentsHeld = await binding.read(heldName);
        if (contentsHeld === null) continue;
        const heldBytes = utf8Bytes(contentsHeld);
        held += heldBytes;
        if (heldName === name) replaced = heldBytes;
      }
      // A replaced file frees its previous size before the new content lands.
      if (held - replaced + bytes > maxBytes) {
        return {
          ok: false,
          reason: 'mobile_private_file_store_full',
          detail: `the store holds ${held - replaced} of ${maxBytes} bytes once ${name} is replaced`
        };
      }
      await binding.write(name, contents);
      return { ok: true, name, bytes };
    },
    async remove(name) {
      await binding.remove(assertName(name));
    },
    list,
    usage
  };
}

export interface MobilePrivateReadCacheOptions {
  /** Cached reads the cache will hold (default 64). */
  readonly maxEntries?: number;
  /** Total UTF-8 bytes of envelopes (default 2 MiB). */
  readonly maxBytes?: number;
  /** One cached payload's envelope bound (default 512 KiB). */
  readonly maxValueBytes?: number;
  /** File-name prefix; lets a host share one directory with other stores. */
  readonly prefix?: string;
}

interface CacheEnvelope {
  readonly version: 1;
  readonly key: string;
  readonly fetchedAt: number;
  readonly value: unknown;
}

/** FNV-1a 64-bit over the key's UTF-8 bytes; 16 hex characters, collision-detected on read. */
const hashKey = (key: string): string => {
  let hash = 0xcbf29ce484222325n;
  const prime = 0x100000001b3n;
  const mask = 0xffffffffffffffffn;
  for (const byte of new TextEncoder().encode(key)) {
    hash ^= BigInt(byte);
    hash = (hash * prime) & mask;
  }
  return hash.toString(16).padStart(16, '0');
};

const parseEnvelope = (text: string, key: string): CacheEnvelope | null => {
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    return null;
  }
  if (typeof parsed !== 'object' || parsed === null) return null;
  const candidate = parsed as Partial<CacheEnvelope>;
  if (candidate.version !== 1) return null;
  if (candidate.key !== key) return null;
  if (typeof candidate.fetchedAt !== 'number' || !Number.isFinite(candidate.fetchedAt)) return null;
  if (!('value' in candidate)) return null;
  return {
    version: 1,
    key,
    fetchedAt: candidate.fetchedAt,
    value: candidate.value
  };
};

/**
 * `MobileReadCachePort` over the private-file store. Capacity failures evict
 * the OLDEST cached reads first (by their own `fetchedAt`); an envelope larger
 * than `maxValueBytes` is not cached at all. Both are honest cache behaviour:
 * a cache may forget, and a later offline read then reports
 * `mobile_read_offline_uncached` instead of showing an old page as fresh.
 */
export function createMobilePrivateReadCache(
  binding: PrivateFilesBinding,
  options: MobilePrivateReadCacheOptions = {}
): MobileReadCachePort {
  const prefix = options.prefix ?? 'read-';
  if (!NAME.test(`${prefix}0123456789abcdef`)) {
    throw new TypeError('read-cache 前缀必须保持文件名扁平且以字母数字开头。');
  }
  const fileName = (key: string): string => `${prefix}${hashKey(key)}`;
  const store = createMobilePrivateFileStore(binding, {
    maxFiles: options.maxEntries ?? 64,
    maxBytes: options.maxBytes ?? 2 * 1024 * 1024,
    maxValueBytes: options.maxValueBytes ?? 512 * 1024
  });

  const entries = async (): Promise<
    Array<{ name: string; envelope: CacheEnvelope; bytes: number }>
  > => {
    const found: Array<{ name: string; envelope: CacheEnvelope; bytes: number }> = [];
    for (const name of await store.list()) {
      if (!name.startsWith(prefix)) continue;
      const text = await store.read(name);
      if (text === null) continue;
      // The key is not known from the file name; accept any well-formed
      // envelope here — eviction only needs `fetchedAt`.
      let parsed: unknown;
      try {
        parsed = JSON.parse(text);
      } catch {
        await store.remove(name);
        continue;
      }
      if (
        typeof parsed !== 'object' ||
        parsed === null ||
        (parsed as { version?: unknown }).version !== 1 ||
        typeof (parsed as { key?: unknown }).key !== 'string' ||
        typeof (parsed as { fetchedAt?: unknown }).fetchedAt !== 'number'
      ) {
        await store.remove(name);
        continue;
      }
      found.push({ name, envelope: parsed as CacheEnvelope, bytes: utf8Bytes(text) });
    }
    return found;
  };

  return {
    async read(key) {
      const text = await store.read(fileName(key));
      if (text === null) return undefined;
      const envelope = parseEnvelope(text, key);
      if (envelope === null) {
        // A corrupt or foreign envelope is a miss, never a guessed value.
        await store.remove(fileName(key));
        return undefined;
      }
      const cached: MobileCachedRead = { value: envelope.value, fetchedAt: envelope.fetchedAt };
      return cached;
    },
    async write(key, cached) {
      const envelope: CacheEnvelope = {
        version: 1,
        key,
        fetchedAt: cached.fetchedAt,
        value: cached.value
      };
      let text: string;
      try {
        text = JSON.stringify(envelope);
      } catch {
        // A non-JSON value cannot come from the validated read surface; not
        // caching it is better than writing an unreadable file.
        return;
      }
      const name = fileName(key);
      const bytes = utf8Bytes(text);
      // Evict oldest-first until this write fits; bounded, so the loop ends.
      const held = await entries();
      let files = held.length;
      let total = held.reduce((sum, entry) => sum + entry.bytes, 0);
      const replacing = held.find((entry) => entry.name === name);
      if (replacing !== undefined) {
        files -= 1;
        total -= replacing.bytes;
      }
      const maxEntries = options.maxEntries ?? 64;
      const maxBytes = options.maxBytes ?? 2 * 1024 * 1024;
      const oldestFirst = held
        .filter((entry) => entry.name !== name)
        .sort((left, right) => left.envelope.fetchedAt - right.envelope.fetchedAt);
      while ((files >= maxEntries || total + bytes > maxBytes) && oldestFirst.length > 0) {
        const victim = oldestFirst.shift();
        if (victim === undefined) break;
        await store.remove(victim.name);
        files -= 1;
        total -= victim.bytes;
      }
      if (files >= maxEntries || total + bytes > maxBytes) return;
      // Capacity is now bounded; an over-size envelope is refused by the store
      // (not cached) rather than thrown into the caller's read path.
      await store.write(name, text);
    }
  };
}
