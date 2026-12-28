import { deferred } from './helpers/resource-deferred.js';
import { it, expect } from 'vitest';
import { ArtifactService, InMemoryArtifactMetaStore, InMemoryBlobStore } from '@keeco/artifacts';
import { encodeTraceArchiveAsync, decodeTraceArchiveAsync } from '@keeco/traces';
import { ExecutionCapacity, executionCapacity } from '@keeco/agent-runtime';
import { newEntityId } from '@keeco/ids';
import { gzipSync } from 'node:zlib';
it('bounds GC enumeration and resumes progress over successive passes', async () => {
  const blobs = new InMemoryBlobStore(),
    meta = new InMemoryArtifactMetaStore(),
    service = new ArtifactService(meta, blobs);
  for (let i = 0; i < 1000; i++) blobs.blobs.set(`objects/aa/bb/${i}`, Buffer.from('orphan'));
  let reads = 0;
  const scan = blobs.scanBlobs.bind(blobs);
  blobs.scanBlobs = async function* () {
    for await (const key of scan()) {
      reads++;
      yield key;
    }
  };
  await service.collectGarbage({ limit: 10 });
  expect(reads).toBe(10);
  expect(blobs.blobs.size).toBe(990);
  await service.collectGarbage({ limit: 10 });
  expect(reads).toBe(20);
  expect(blobs.blobs.size).toBe(980);
  await service.close();
});
it('refuses bytes before exceeding shared storage and upload reservations', async () => {
  const meta = new InMemoryArtifactMetaStore(),
    blobs = new InMemoryBlobStore(),
    limits = {
      maxObjectBytes: 10,
      maxStoredBytes: 20,
      maxOwnerStoredBytes: 20,
      maxUploads: 1,
      maxOwnerUploads: 1
    };
  const a = new ArtifactService(meta, blobs, undefined, limits),
    b = new ArtifactService(meta, blobs, undefined, limits);
  const gate = deferred<void>(),
    entered = deferred<void>();
  const tenantId = newEntityId(),
    createdBy = newEntityId();
  const put = (service: ArtifactService, content: AsyncIterable<Uint8Array>) =>
    service.put({ tenantId, createdBy, name: 'file', mediaType: 'text/plain', content });
  const first = put(
    a,
    (async function* () {
      entered.resolve();
      await gate.promise;
      yield Buffer.from('ok');
    })()
  );
  await entered.promise;
  await expect(
    put(
      b,
      (async function* () {
        yield Buffer.from('no');
      })()
    )
  ).rejects.toThrow('产物存储或上传容量超出上限。');
  gate.resolve();
  await first;
  await expect(
    put(
      b,
      (async function* () {
        yield Buffer.alloc(11);
      })()
    )
  ).rejects.toThrow('产物上传超出资源限制。');
  await a.close();
  await b.close();
});
it('asynchronous trace codecs round trip and reject compression bombs', async () => {
  const value = { text: 'payload'.repeat(100000) };
  const archive = await encodeTraceArchiveAsync(value);
  expect(await decodeTraceArchiveAsync(archive.body)).toEqual(value);
  await expect(encodeTraceArchiveAsync({ text: 'x'.repeat(9 * 1024 * 1024) })).rejects.toThrow(
    'size_exceeded'
  );
  await expect(decodeTraceArchiveAsync(gzipSync('x'.repeat(9 * 1024 * 1024)))).rejects.toThrow();
});
it('rejects codec work beyond the shared in-flight limit', async () => {
  const results = await Promise.allSettled(
    Array.from({ length: 5 }, () => encodeTraceArchiveAsync({ text: 'x'.repeat(1024 * 1024) }))
  );
  expect(results.filter((row) => row.status === 'fulfilled')).toHaveLength(4);
  expect(
    results.filter(
      (row) => row.status === 'rejected' && String(row.reason).includes('capacity_exceeded')
    )
  ).toHaveLength(1);
});
it('shares authority capacity across execution lanes and releases idempotently', () => {
  const authority = newEntityId(),
    a = executionCapacity(authority, 2),
    b = executionCapacity(authority, 2);
  const first = a.tryAcquire()!,
    second = b.tryAcquire()!;
  expect(a.tryAcquire()).toBeNull();
  first();
  first();
  expect(a.inFlight).toBe(1);
  expect(b.tryAcquire()).toBeTypeOf('function');
  second();
  expect(new ExecutionCapacity(1).inFlight).toBe(0);
});
