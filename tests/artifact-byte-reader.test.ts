/**
 * E01 round-7 — the byte-reader contract at the BYTE-IO OWNER:
 * `ArtifactBlobStore.openByteRead(key, {signal})`.
 *
 * FsBlobStore is checked against REAL files: aborting destroys the actual
 * fs.Readable (a pending pull settles promptly — never waits out the disk),
 * close() awaits the stream's 'close' event (the confirmed release), and the
 * borrowed abort listener always goes back. InMemoryBlobStore implements the
 * same contract for the no-disk profile.
 */
import { createHash } from 'node:crypto';
import fsDefault from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { getEventListeners } from 'node:events';
import { afterAll, describe, expect, it } from 'vitest';
import { Readable } from 'node:stream';
import {
  FsBlobStore,
  InMemoryBlobStore,
  blobKeyForDigest,
  byteReaderFromStream
} from '@keeco/artifacts';

const encoder = new TextEncoder();

async function* chunksOf(bytes: Uint8Array, size = 16): AsyncGenerator<Uint8Array> {
  for (let offset = 0; offset < bytes.byteLength; offset += size)
    yield bytes.slice(offset, offset + size);
}

const roots: string[] = [];
afterAll(async () => {
  for (const root of roots) await rm(root, { recursive: true, force: true });
});

/** A real committed blob in a real temp directory. */
async function fsBlob(bytes: Uint8Array): Promise<{ store: FsBlobStore; blobKey: string }> {
  const root = await mkdtemp(join(tmpdir(), 'keeco-e01-r7-'));
  roots.push(root);
  const store = new FsBlobStore(root);
  const digestHex = createHash('sha256').update(bytes).digest('hex');
  const staged = await store.putStaging('st-fs', chunksOf(bytes));
  expect(staged.digestHex).toBe(digestHex);
  const blobKey = await store.commit('st-fs', staged.digestHex);
  expect(blobKey).toBe(blobKeyForDigest(digestHex, 'st-fs'));
  return { store, blobKey };
}

describe('byte reader contract: FsBlobStore (real files)', () => {
  it('reads the exact committed bytes through next()', async () => {
    const bytes = encoder.encode('# real file bytes\n'.repeat(4));
    const { store, blobKey } = await fsBlob(bytes);
    const reader = await store.openByteRead(blobKey);
    const parts: Uint8Array[] = [];
    let total = 0;
    for (let i = 0; i < 100; i += 1) {
      const next = await reader.next();
      if (next.done) break;
      parts.push(next.value);
      total += next.value.byteLength;
    }
    expect(total).toBe(bytes.byteLength);
    const merged = new Uint8Array(total);
    let offset = 0;
    for (const part of parts) {
      merged.set(part, offset);
      offset += part.byteLength;
    }
    expect(merged).toEqual(bytes);
    await reader.close();
  });

  it('a mid-read abort settles the read promptly and never drains the file', async () => {
    // 1 MiB of real file bytes: dozens of pulls remain when the abort lands.
    const bytes = encoder.encode('0123456789abcdef'.repeat(65_536));
    const { store, blobKey } = await fsBlob(bytes);
    const controller = new AbortController();
    const reader = await store.openByteRead(blobKey, { signal: controller.signal });
    let pulled = 0;
    // Consume a few chunks, then cancel with plenty of file left.
    for (let i = 0; i < 4; i += 1) {
      const next = await reader.next();
      if (next.done) break;
      pulled += next.value.byteLength;
    }
    controller.abort();
    // The owner settles the read from the abort itself: the next pull ends
    // (rejected as canceled, or done) without waiting out any disk IO, and it
    // never yields the remaining ~1MiB.
    const start = Date.now();
    let deliveredAfterAbort = 0;
    await reader.next().then(
      (result) => {
        if (!result.done) deliveredAfterAbort = result.value.byteLength;
      },
      () => {
        // Rejected as canceled — an equally prompt, byte-free settlement.
      }
    );
    const elapsed = Date.now() - start;
    expect(elapsed).toBeLessThan(1_000);
    expect(deliveredAfterAbort).toBe(0);
    expect(pulled).toBeLessThan(bytes.byteLength);
    await reader.close(); // confirmed release; also repeat-safe below
    await expect(reader.close()).resolves.toBeUndefined();
    await expect(reader.next()).resolves.toMatchObject({ done: true });
    // The borrowed listener went back.
    expect(getEventListeners(controller.signal, 'abort')).toHaveLength(0);
  });

  it('a pre-aborted open refuses the read before any byte leaves the file', async () => {
    const bytes = encoder.encode('# pre-aborted\n');
    const { store, blobKey } = await fsBlob(bytes);
    const controller = new AbortController();
    controller.abort();
    const reader = await store.openByteRead(blobKey, { signal: controller.signal });
    await expect(reader.next()).rejects.toBeInstanceOf(Error);
    await reader.close();
    expect(getEventListeners(controller.signal, 'abort')).toHaveLength(0);
  });

  it('a release-time fd close FAILURE fails the close settlement — never reported as confirmed', async () => {
    // E01 round-8 review counterexample: wrap the REAL fs.close so the fd is
    // genuinely closed but its callback receives an injected EIO — the stream
    // still emits 'close', so the old reader resolved the release as
    // confirmed. The recorded error must FAIL close()'s settlement, and the
    // same rejection returns for every repeated close.
    const bytes = encoder.encode('# release fails with EIO\n');
    const { store, blobKey } = await fsBlob(bytes);
    const reader = await store.openByteRead(blobKey);
    const first = await reader.next();
    expect(first.done).toBe(false);
    expect(first.done ? 0 : first.value.byteLength).toBeGreaterThan(0);
    const fsModule = fsDefault as unknown as { close: (...args: unknown[]) => unknown };
    const originalClose = fsModule.close;
    let injected = 0;
    try {
      fsModule.close = ((...args: unknown[]) => {
        injected += 1;
        const fd = args[0] as number;
        const callback = args[args.length - 1] as (error: Error | null) => void;
        return (originalClose as (fd: number, cb: (error: Error | null) => void) => void)(
          fd,
          (error) => callback(error ?? Object.assign(new Error('injected EIO'), { code: 'EIO' }))
        );
      }) as unknown as (...args: unknown[]) => unknown;
      await expect(reader.close()).rejects.toMatchObject({ code: 'EIO' });
    } finally {
      fsModule.close = originalClose;
    }
    expect(injected).toBe(1); // the fault really landed in the fs layer
    // Repeat-safe: the SAME failed settlement returns; the read is ended.
    await expect(reader.close()).rejects.toMatchObject({ code: 'EIO' });
    await expect(reader.next()).resolves.toMatchObject({ done: true });
  });
});

describe('byte reader contract: InMemoryBlobStore', () => {
  async function memoryBlob(
    bytes: Uint8Array
  ): Promise<{ store: InMemoryBlobStore; blobKey: string }> {
    const store = new InMemoryBlobStore();
    const staged = await store.putStaging('st-mem', chunksOf(bytes));
    const blobKey = await store.commit('st-mem', staged.digestHex);
    return { store, blobKey };
  }

  it('delivers exactly the stored bytes, once, and closes repeatably', async () => {
    const bytes = encoder.encode('# memory bytes\n');
    const { store, blobKey } = await memoryBlob(bytes);
    const reader = await store.openByteRead(blobKey);
    const first = await reader.next();
    expect(first.done).toBe(false);
    expect(first.done ? undefined : first.value).toEqual(bytes);
    await expect(reader.next()).resolves.toMatchObject({ done: true });
    await reader.close();
    await expect(reader.close()).resolves.toBeUndefined();
    await expect(reader.next()).resolves.toMatchObject({ done: true });
  });

  it('ends the read from the abort and releases the borrowed listener', async () => {
    const bytes = encoder.encode('# abortable memory\n');
    const { store, blobKey } = await memoryBlob(bytes);
    const controller = new AbortController();
    const reader = await store.openByteRead(blobKey, { signal: controller.signal });
    expect(getEventListeners(controller.signal, 'abort')).toHaveLength(1);
    controller.abort();
    // Aborted before the pull: no byte is delivered.
    await expect(reader.next()).resolves.toMatchObject({ done: true });
    await reader.close();
    expect(getEventListeners(controller.signal, 'abort')).toHaveLength(0);
  });

  it('a pre-aborted open ends without delivering anything', async () => {
    const bytes = encoder.encode('# pre-aborted memory\n');
    const { store, blobKey } = await memoryBlob(bytes);
    const controller = new AbortController();
    controller.abort();
    const reader = await store.openByteRead(blobKey, { signal: controller.signal });
    await expect(reader.next()).resolves.toMatchObject({ done: true });
    await reader.close();
  });

  it('detaches the borrowed abort listener when a natural read finishes without close()', async () => {
    const bytes = encoder.encode('# natural-end memory\n');
    const { store, blobKey } = await memoryBlob(bytes);
    const controller = new AbortController();
    const reader = await store.openByteRead(blobKey, { signal: controller.signal });
    expect(getEventListeners(controller.signal, 'abort')).toHaveLength(1);
    const first = await reader.next();
    expect(first.done).toBe(false);
    await expect(reader.next()).resolves.toMatchObject({ done: true });
    expect(getEventListeners(controller.signal, 'abort')).toHaveLength(0);
  });
});

describe('byte reader contract: byteReaderFromStream', () => {
  it('detaches the borrowed abort listener when the underlying stream errors during next()', async () => {
    const stream = new Readable({
      read() {
        this.destroy(Object.assign(new Error('stream EIO'), { code: 'EIO' }));
      }
    });
    const controller = new AbortController();
    const reader = byteReaderFromStream(stream, controller.signal);
    expect(getEventListeners(controller.signal, 'abort')).toHaveLength(1);
    await expect(reader.next()).rejects.toMatchObject({ code: 'EIO' });
    expect(getEventListeners(controller.signal, 'abort')).toHaveLength(0);
  });

  it('settles close() cleanly and detaches the abort listener when the stream is already closed', async () => {
    const stream = new Readable({ read() {} });
    const closedEvent = new Promise<void>((resolve) => stream.once('close', resolve));
    stream.destroy();
    await closedEvent;
    expect(stream.closed).toBe(true);

    const controller = new AbortController();
    const reader = byteReaderFromStream(stream, controller.signal);
    const closeResult = await Promise.race([
      reader.close().then(() => 'closed'),
      new Promise<string>((resolve) => setTimeout(() => resolve('timeout'), 300))
    ]);
    expect(closeResult).toBe('closed');
    expect(getEventListeners(controller.signal, 'abort')).toHaveLength(0);
  });
});
