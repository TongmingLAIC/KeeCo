/**
 * ObjectStore port: byte storage behind a narrow key-value surface. The
 * trace-archive plane stores gzipped JSON payloads; the BlobStore port for
 * artifacts plugs into local disk today and the same ObjectStore port for
 * object storage later.
 *
 * Key rules:
 *  - keys are relative POSIX paths (`tenant=local/date=2026-09-21/x.json.gz`);
 *    the store implementation owns bucket/prefix addressing, never callers;
 *  - get() returns null on absence (a cold read is a normal path, not an
 *    error); delete() is idempotent;
 *  - list(prefix) returns every key under the prefix, paginating internally.
 */

export class ObjectStoreError extends Error {
  constructor(
    message: string,
    readonly code: string,
    readonly statusCode?: number,
    readonly resourceKey?: string
  ) {
    super(message);
    this.name = 'ObjectStoreError';
  }
}

export interface ObjectStore {
  put(key: string, body: Buffer, contentType?: string): Promise<void>;
  /** null = key absent. Everything else non-2xx throws ObjectStoreError. */
  get(key: string): Promise<Buffer | null>;
  /** Idempotent: absent keys are a no-op. */
  delete(key: string): Promise<void>;
  /** All keys under the prefix, in lexicographic order. */
  list(prefix: string): Promise<string[]>;
  /** Create the owning bucket when the provider supports/requires it. */
  ensureBucket?(): Promise<void>;
}

export function assertStoreKey(key: string): void {
  if (
    key.length === 0 ||
    key.length > 1024 ||
    key.startsWith('/') ||
    key.includes('//') ||
    key.split('/').some((segment) => segment === '.' || segment === '..') ||
    // eslint-disable-next-line no-control-regex -- control bytes are exactly what must be rejected in keys
    /[\x00-\x1f]/.test(key)
  ) {
    throw new ObjectStoreError(`对象键无效：${JSON.stringify(key)}`, 'invalid_key');
  }
}

/** In-memory store for tests and local flows without object storage. */
export class InMemoryObjectStore implements ObjectStore {
  private readonly objects = new Map<string, Buffer>();

  async put(key: string, body: Buffer): Promise<void> {
    assertStoreKey(key);
    this.objects.set(key, Buffer.from(body));
  }

  async get(key: string): Promise<Buffer | null> {
    assertStoreKey(key);
    return this.objects.has(key) ? Buffer.from(this.objects.get(key)!) : null;
  }

  async delete(key: string): Promise<void> {
    assertStoreKey(key);
    this.objects.delete(key);
  }

  async list(prefix: string): Promise<string[]> {
    return [...this.objects.keys()].filter((key) => key.startsWith(prefix)).sort();
  }
}
