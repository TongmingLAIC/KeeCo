import { createHash } from 'node:crypto';
import { mkdir, open, opendir, readdir, rename, rm, stat } from 'node:fs/promises';
import { createReadStream } from 'node:fs';
import { dirname, join, resolve, sep } from 'node:path';
import type { Readable } from 'node:stream';

import type {
  ArtifactBlobStore,
  ArtifactByteReader,
  ByteReadContext,
  StagingResult
} from './blob-port.js';
import { blobKeyForDigest, stagingKeyForId } from './blob-port.js';
export * from './blob-port.js';

/**
 * Shared cancellable-reader adapter over a Node Readable (the E01 round-7/8
 * contract), used by every blob backend whose bytes arrive as a stream:
 * aborting the signal DESTROYS the stream so a pending pull settles promptly
 * and no late byte is delivered; close() confirms the release via the
 * stream's 'close' event rather than assuming it, is repeat-safe, and rejects
 * when the release itself failed.
 */
export function byteReaderFromStream(
  stream: Readable,
  signal: AbortSignal | null
): ArtifactByteReader {
  const iterator = stream[Symbol.asyncIterator]();
  // The CONFIRMATION channel: node streams always emit 'close' after
  // destroy() (autoDestroy), so awaiting this promise is a real release
  // confirmation, not an assumption that a generator's return reached the
  // underlying byte source.
  let confirmClose!: () => void;
  const closed = new Promise<void>((resolve) => {
    confirmClose = resolve;
  });
  stream.once('close', confirmClose);
  // E01 round-8 — release failures are settlement facts, not noise. The only
  // EXPECTED stream error is the deliberate cancel's destroy(error); every
  // other error (e.g. EIO while closing) is recorded and surfaces through
  // close()'s settlement — a release that failed is never reported as
  // confirmed. The listener also keeps a destroy() outside active iteration
  // from crashing the process.
  let releaseError: Error | null = null;
  let canceled = false;
  stream.once('error', (error) => {
    if (!canceled) releaseError = error;
  });
  let released = false;
  let closing: Promise<void> | null = null;
  const detach = () => {
    if (signal !== null && !released) {
      released = true;
      signal.removeEventListener('abort', onAbort);
    }
  };
  const onAbort = () => {
    // REAL interruption: destroying the Readable settles any pending
    // iteration at once — no late chunk is ever delivered afterwards.
    canceled = true;
    stream.destroy(new Error('artifact byte read canceled'));
  };
  if (signal !== null) {
    if (signal.aborted) onAbort();
    else signal.addEventListener('abort', onAbort, { once: true });
  }
  return {
    next() {
      if (closing !== null) return Promise.resolve({ done: true, value: undefined });
      return iterator.next().then((result) => {
        if (result.done) detach(); // natural end: give the borrowed signal back
        return result;
      });
    },
    close() {
      if (closing === null) {
        closing = (async () => {
          detach();
          // Clean release (no error): a pending pull settles as ended, and
          // the awaited 'close' event is the byte-source-level confirmation.
          // A release-time error recorded by the listener FAILS the release —
          // the same settlement returns for every repeated close.
          stream.destroy();
          await closed;
          if (releaseError !== null) throw releaseError;
        })();
      }
      return closing;
    }
  };
}

async function* readStreamToIterable(stream: NodeJS.ReadableStream): AsyncIterable<Uint8Array> {
  for await (const chunk of stream) {
    yield typeof chunk === 'string' ? new TextEncoder().encode(chunk) : (chunk as Uint8Array);
  }
}

export class FsBlobStore implements ArtifactBlobStore {
  async *scanStaging(): AsyncGenerator<string> {
    for await (const key of this.scanDirectory('staging'))
      if (key.endsWith('.part')) yield key.slice(8, -5);
  }
  scanBlobs(): AsyncGenerator<string> {
    return this.scanDirectory('objects');
  }
  private async *scanDirectory(prefix: string): AsyncGenerator<string> {
    let directory;
    try {
      directory = await opendir(this.confine(prefix));
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return;
      throw error;
    }
    for await (const entry of directory) {
      const key = `${prefix}/${entry.name}`;
      if (entry.isDirectory()) yield* this.scanDirectory(key);
      else if (entry.isFile()) yield key;
    }
  }
  private readonly root: string;

  constructor(rootDirectory: string) {
    this.root = resolve(rootDirectory);
  }

  /** Confinement guard: a key must resolve INSIDE the root. */
  private confine(key: string): string {
    if (key.includes('..') || key.startsWith('/') || key.includes('\\') || key.includes('\0')) {
      throw new Error(`artifact blob key escapes root: ${key}`);
    }
    const path = resolve(this.root, key);
    if (path !== this.root && !path.startsWith(this.root + sep)) {
      throw new Error(`artifact blob key escapes root: ${key}`);
    }
    return path;
  }

  async putStaging(stagingId: string, content: AsyncIterable<Uint8Array>): Promise<StagingResult> {
    const path = this.confine(stagingKeyForId(stagingId));
    await mkdir(dirname(path), { recursive: true });
    const handle = await open(path, 'w');
    const hash = createHash('sha256');
    let sizeBytes = 0;
    try {
      for await (const chunk of content) {
        hash.update(chunk);
        sizeBytes += chunk.byteLength;
        await handle.writeFile(chunk);
      }
      await handle.sync();
    } finally {
      await handle.close();
    }
    return { digestHex: hash.digest('hex'), sizeBytes };
  }

  async commit(stagingId: string, digestHex: string): Promise<string> {
    const stagingPath = this.confine(stagingKeyForId(stagingId));
    const blobKey = blobKeyForDigest(digestHex, stagingId);
    const target = this.confine(blobKey);
    await mkdir(dirname(target), { recursive: true });
    // Content-addressed dedupe: an existing identical object wins; drop staging.
    try {
      await stat(target);
      await rm(stagingPath, { force: true });
      return blobKey;
    } catch {
      /* target absent — commit below */
    }
    await rename(stagingPath, target);
    // Publication must survive a process/power interruption after metadata
    // commits, including newly-created digest directories. Windows cannot
    // fsync a directory handle (FlushFileBuffers needs write access), so the
    // rename alone carries durability there — same guard as the object store.
    if (process.platform !== 'win32') {
      for (let directory = dirname(target); ; directory = dirname(directory)) {
        const handle = await open(directory, 'r');
        try {
          await handle.sync();
        } finally {
          await handle.close();
        }
        if (directory === this.root) break;
      }
    }
    return blobKey;
  }

  async openRead(blobKey: string): Promise<AsyncIterable<Uint8Array>> {
    const path = this.confine(blobKey);
    await stat(path); // throws when absent
    return readStreamToIterable(createReadStream(path));
  }

  async openByteRead(blobKey: string, context: ByteReadContext = {}): Promise<ArtifactByteReader> {
    const path = this.confine(blobKey);
    await stat(path); // throws when absent
    return byteReaderFromStream(createReadStream(path), context.signal ?? null);
  }

  async deleteBlob(blobKey: string): Promise<void> {
    await rm(this.confine(blobKey), { force: true });
  }

  async blobInfo(blobKey: string): Promise<{ sizeBytes: number } | null> {
    try {
      const info = await stat(this.confine(blobKey));
      return info.isFile() ? { sizeBytes: info.size } : null;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
      throw error;
    }
  }

  async inspectStaging(stagingId: string): Promise<StagingResult | null> {
    const path = this.confine(stagingKeyForId(stagingId));
    let info;
    try {
      info = await stat(path);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
      throw error;
    }
    if (!info.isFile()) return null;
    const hash = createHash('sha256');
    let sizeBytes = 0;
    for await (const chunk of createReadStream(path)) {
      hash.update(chunk as Buffer);
      sizeBytes += (chunk as Buffer).byteLength;
    }
    return { digestHex: hash.digest('hex'), sizeBytes };
  }

  async discardStaging(stagingId: string): Promise<void> {
    await rm(this.confine(stagingKeyForId(stagingId)), { force: true });
  }

  async listStaging(): Promise<string[]> {
    const dir = this.confine('staging');
    try {
      const entries = await readdir(dir);
      return entries.filter((name) => name.endsWith('.part')).map((name) => name.slice(0, -5));
    } catch {
      return [];
    }
  }

  async listBlobs(): Promise<string[]> {
    const base = this.confine('objects');
    const out: string[] = [];
    const walk = async (dir: string, prefix: string): Promise<void> => {
      let entries;
      try {
        entries = await readdir(dir, { withFileTypes: true });
      } catch {
        return;
      }
      for (const entry of entries) {
        const rel = prefix === '' ? entry.name : `${prefix}/${entry.name}`;
        if (entry.isDirectory()) await walk(join(dir, entry.name), rel);
        else out.push(rel);
      }
    };
    await walk(base, '');
    return out.map((rel) => `objects/${rel}`);
  }
}

export class InMemoryBlobStore implements ArtifactBlobStore {
  async *scanStaging(): AsyncGenerator<string> {
    yield* this.staging.keys();
  }
  async *scanBlobs(): AsyncGenerator<string> {
    yield* this.blobs.keys();
  }
  readonly blobs = new Map<string, Uint8Array>();
  readonly staging = new Map<string, Uint8Array>();

  async putStaging(stagingId: string, content: AsyncIterable<Uint8Array>): Promise<StagingResult> {
    const hash = createHash('sha256');
    const parts: Uint8Array[] = [];
    let sizeBytes = 0;
    for await (const chunk of content) {
      hash.update(chunk);
      sizeBytes += chunk.byteLength;
      parts.push(Uint8Array.from(chunk));
    }
    const merged = new Uint8Array(sizeBytes);
    let offset = 0;
    for (const part of parts) {
      merged.set(part, offset);
      offset += part.byteLength;
    }
    this.staging.set(stagingId, merged);
    return { digestHex: hash.digest('hex'), sizeBytes };
  }

  async commit(stagingId: string, digestHex: string): Promise<string> {
    const bytes = this.staging.get(stagingId);
    if (!bytes) throw new Error(`staging upload not found: ${stagingId}`);
    const blobKey = blobKeyForDigest(digestHex, stagingId);
    this.blobs.set(blobKey, bytes);
    this.staging.delete(stagingId);
    return blobKey;
  }

  async openRead(blobKey: string): Promise<AsyncIterable<Uint8Array>> {
    const bytes = this.blobs.get(blobKey);
    if (!bytes) throw new Error(`blob not found: ${blobKey}`);
    const copy = new Uint8Array(bytes);
    return (async function* () {
      yield copy;
    })();
  }

  async openByteRead(blobKey: string, context: ByteReadContext = {}): Promise<ArtifactByteReader> {
    const bytes = this.blobs.get(blobKey);
    if (!bytes) throw new Error(`blob not found: ${blobKey}`);
    const copy = new Uint8Array(bytes);
    const signal = context.signal ?? null;
    let closed = false;
    let delivered = false;
    let closing: Promise<void> | null = null;
    const detach = () => {
      if (signal !== null) signal.removeEventListener('abort', onAbort);
    };
    const onAbort = () => {
      closed = true;
    };
    if (signal !== null) {
      if (signal.aborted) closed = true;
      else signal.addEventListener('abort', onAbort, { once: true });
    }
    return {
      // In-memory bytes never block on IO, so an abort can only land between
      // pulls: the flag ends the read on the next settle, per the contract.
      next() {
        if (closed || delivered) return Promise.resolve({ done: true, value: undefined });
        delivered = true;
        return Promise.resolve({ done: false, value: copy });
      },
      close() {
        if (closing === null) {
          closed = true;
          detach();
          closing = Promise.resolve();
        }
        return closing;
      }
    };
  }

  async deleteBlob(blobKey: string): Promise<void> {
    this.blobs.delete(blobKey);
  }

  async blobInfo(blobKey: string): Promise<{ sizeBytes: number } | null> {
    const bytes = this.blobs.get(blobKey);
    return bytes ? { sizeBytes: bytes.byteLength } : null;
  }

  async inspectStaging(stagingId: string): Promise<StagingResult | null> {
    const bytes = this.staging.get(stagingId);
    if (!bytes) return null;
    return {
      digestHex: createHash('sha256').update(bytes).digest('hex'),
      sizeBytes: bytes.byteLength
    };
  }

  async discardStaging(stagingId: string): Promise<void> {
    this.staging.delete(stagingId);
  }

  async listStaging(): Promise<string[]> {
    return [...this.staging.keys()];
  }

  async listBlobs(): Promise<string[]> {
    return [...this.blobs.keys()];
  }
}
