import { ensureTestLocalOwner } from './helpers/local-owner.js';
import { mkdtemp, open, readFile, rm, writeFile, type FileHandle } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { afterEach, expect, it, vi } from 'vitest';
import { newEntityId } from '@keeco/ids';
import { SqliteDatabase } from '@keeco/storage';
import {
  ArtifactService,
  SqliteArtifactMetaStore,
  SqliteArtifactReferenceIndex,
  FsBlobStore,
  MaterialTransfer,
  ResumableMaterialTransfer
} from '@keeco/artifacts';
const cleanups: (() => Promise<void>)[] = [];
afterEach(async () => {
  for (const close of cleanups.splice(0).reverse()) await close();
});
async function fixture() {
  const dir = await mkdtemp(join(tmpdir(), 'keeco-material-resume-'));
  let db = await SqliteDatabase.open(join(dir, 'data.sqlite'));
  const localOwner = await ensureTestLocalOwner(db);
  let now = Date.now();
  let free = 1024 ** 3;
  const build = async () => {
    const meta = new SqliteArtifactMetaStore(db);
    await meta.initialize();
    const refs = new SqliteArtifactReferenceIndex(db);
    await refs.initialize();
    const blobs = new FsBlobStore(join(dir, 'objects'));
    const artifacts = new ArtifactService(meta, blobs);
    const materials = new MaterialTransfer(
      artifacts,
      refs,
      { review: async () => ({ allowed: true, disposition: 'fixed-copy' }) },
      { now: () => new Date(now) }
    );
    const transfers = new ResumableMaterialTransfer(db, join(dir, 'staging'), materials, {
      now: () => new Date(now),
      availableBytes: async () => free
    });
    await transfers.initialize();
    return { artifacts, materials, transfers, meta };
  };
  let owner = await build();
  const ownerId = localOwner.ownerId,
    pairingId = newEntityId(),
    grantId = newEntityId();
  const bytes = Buffer.alloc(3 * 262144 + 91, 42);
  const manifest = ResumableMaterialTransfer.manifest(
    {
      sourceDeviceId: newEntityId(),
      resourceId: newEntityId(),
      path: 'shared/file.bin',
      version: 1,
      name: 'file.bin',
      mediaType: 'application/octet-stream'
    },
    bytes
  );
  const input = {
    ownerId,
    pairingId,
    grantId,
    sourceId: newEntityId(),
    direction: 'incoming' as const,
    requestKey: 'material-request',
    manifest,
    descriptor: {
      tenantId: newEntityId(),
      createdBy: newEntityId(),
      name: manifest.name,
      mediaType: manifest.mediaType,
      digest: manifest.digest,
      purpose: 'reference' as const,
      recipients: [ownerId],
      retentionUntil: new Date(now + 86400000).toISOString()
    },
    expiresAt: new Date(now + 3600000).toISOString()
  };
  const f = {
    dir,
    bytes,
    input,
    get owner() {
      return owner;
    },
    get db() {
      return db;
    },
    advance: (ms: number) => (now += ms),
    space: (n: number) => (free = n),
    async restart() {
      await db.close();
      db = await SqliteDatabase.open(join(dir, 'data.sqlite'));
      owner = await build();
    },
    async prepare() {
      return owner.transfers.prepare(input);
    },
    async fill(id: string) {
      for (const c of manifest.chunks)
        await owner.transfers.putChunk(
          ownerId,
          id,
          c.index,
          bytes.subarray(c.index * 262144, c.index * 262144 + c.sizeBytes)
        );
      await owner.transfers.verify(ownerId, id);
    }
  };
  cleanups.push(async () => {
    await db.close();
    await rm(dir, { recursive: true, force: true });
  });
  return f;
}
it('persists acknowledged blocks, rejects corrupt/replayed-different blocks and resumes after reopening SQLite', async () => {
  const f = await fixture(),
    r = await f.prepare(),
    t = f.owner.transfers;
  await t.putChunk(r.ownerId, r.id, 0, f.bytes.subarray(0, 262144));
  await t.putChunk(r.ownerId, r.id, 0, f.bytes.subarray(0, 262144));
  await expect(t.putChunk(r.ownerId, r.id, 0, Buffer.alloc(262144))).rejects.toMatchObject({
    code: 'material_digest_mismatch'
  });
  await expect(t.verify(r.ownerId, r.id)).rejects.toThrow();
  await expect(t.status(newEntityId(), r.id)).rejects.toMatchObject({
    code: 'material_not_permitted'
  });
  await t.setState(r.ownerId, r.id, 'transferring');
  await f.restart();
  expect((await f.owner.transfers.status(r.ownerId, r.id)).confirmed).toEqual([0]);
  expect((await f.owner.transfers.status(r.ownerId, r.id)).state).toBe('paused');
  await f.fill(r.id);
  const done = await f.owner.transfers.commit(r.ownerId, r.id, async () => {});
  expect(done.state).toBe('committed');
  expect((await f.owner.materials.receipt(r.descriptor.tenantId, r.id))?.artifactId).toBe(
    done.receipt?.artifactId
  );
});
it('keeps a verified incoming copy when the previous artifact generation is missing', async () => {
  const f = await fixture();
  const { transfers, artifacts } = f.owner;
  const { tenantId, createdBy, name, mediaType } = f.input.descriptor;
  const upload = () =>
    artifacts.put({
      tenantId,
      createdBy,
      name,
      mediaType,
      content: (async function* () {
        yield f.bytes;
      })()
    });
  const prior = await upload();
  await rm(join(f.dir, 'objects', prior.record.blobKey!));

  const transfer = await f.prepare();
  await f.fill(transfer.id);
  const done = await transfers.commit(transfer.ownerId, transfer.id, async () => {});
  expect(done.state).toBe('committed');
  await expect(readFile(join(f.dir, 'staging', transfer.id, '0'))).rejects.toMatchObject({
    code: 'ENOENT'
  });
  const { record, stream } = await artifacts.open(tenantId, done.receipt!.artifactId);
  const received: Uint8Array[] = [];
  for await (const chunk of stream) received.push(chunk);
  expect(Buffer.concat(received)).toEqual(f.bytes);
  expect((await upload()).record.blobKey).toBe(record.blobKey);
  expect((await artifacts.reconcile({ verifyDigest: true })).repointed).toBe(1);
  expect((await artifacts.get(tenantId, prior.record.id)).blobKey).toBe(record.blobKey);
});
it('reserves bounded space, preserves idempotency and keeps staged bytes unavailable to artifact readers', async () => {
  const f = await fixture();
  f.space(0);
  await expect(f.prepare()).rejects.toMatchObject({ status: 507 });
  f.space(1024 ** 3);
  const r = await f.prepare();
  expect((await f.prepare()).id).toBe(r.id);
  await expect(
    f.owner.transfers.prepare({ ...f.input, manifest: { ...f.input.manifest, version: 2 } })
  ).rejects.toMatchObject({ code: 'material_conflict' });
  expect(await f.owner.materials.receipt(r.descriptor.tenantId, r.id)).toBeNull();
  await expect(f.owner.artifacts.open(r.descriptor.tenantId, r.id)).rejects.toThrow();
  await f.owner.transfers.abort(r.ownerId, r.id);
  await expect(readFile(join(f.dir, 'staging', r.id, '0'))).rejects.toThrow();
  await expect(
    f.owner.transfers.putChunk(r.ownerId, r.id, 0, f.bytes.subarray(0, 262144))
  ).rejects.toThrow();
});
it('detects disk corruption before verification and cleans expired staging', async () => {
  const f = await fixture(),
    r = await f.prepare();
  await f.fill(r.id);
  await writeFile(join(f.dir, 'staging', r.id, '1'), 'corrupt');
  await expect(f.owner.transfers.verify(r.ownerId, r.id)).rejects.toMatchObject({
    code: 'material_digest_mismatch'
  });
  f.advance(3600001);
  await f.owner.transfers.sweep();
  expect((await f.owner.transfers.status(r.ownerId, r.id)).state).toBe('aborted');
});
it('recovers an interrupted publication through the original artifact owner with the same artifact ID', async () => {
  const f = await fixture(),
    r = await f.prepare();
  await f.fill(r.id);
  let count = 0;
  await expect(
    f.owner.transfers.commit(r.ownerId, r.id, async () => {
      if (++count === 3) throw new Error('local authorization interrupted');
    })
  ).rejects.toThrow();
  const prior = await f.owner.materials.receipt(r.descriptor.tenantId, r.id);
  expect(prior?.status).toBe('failed');
  await f.restart();
  const done = await f.owner.transfers.commit(r.ownerId, r.id, async () => {});
  expect(done.receipt?.artifactId).toBe(prior?.artifactId);
  expect(done.state).toBe('committed');
  const replay = await f.owner.transfers.commit(r.ownerId, r.id, async () => {});
  expect(replay.receipt?.artifactId).toBe(done.receipt?.artifactId);
});
it('recovers a lost transfer receipt after successful material publication without creating a second artifact', async () => {
  const f = await fixture(),
    r = await f.prepare();
  await f.fill(r.id);
  const query = f.db.query.bind(f.db);
  let lost = true;
  f.db.query = async (...args: Parameters<typeof query>) => {
    if (
      lost &&
      args[0].startsWith('UPDATE material_transfers SET') &&
      args[1]?.[0] === 'committed'
    ) {
      lost = false;
      throw new Error('lost state write');
    }
    return query(...args);
  };
  await expect(f.owner.transfers.commit(r.ownerId, r.id, async () => {})).rejects.toThrow(
    'lost state write'
  );
  const published = await f.owner.materials.receipt(r.descriptor.tenantId, r.id);
  expect(published?.status).toBe('available');
  const done = await f.owner.transfers.commit(r.ownerId, r.id, async () => {});
  expect(done.receipt?.artifactId).toBe(published?.artifactId);
});
it('deadline cleanup retires interrupted writes and preserves an already available publication', async () => {
  const f = await fixture(),
    r = await f.prepare();
  await f.fill(r.id);
  let checks = 0;
  await expect(
    f.owner.transfers.commit(r.ownerId, r.id, async () => {
      if (++checks === 3) throw new Error('interrupted');
    })
  ).rejects.toThrow();
  f.advance(3600001);
  await f.owner.transfers.sweep();
  expect((await f.owner.transfers.status(r.ownerId, r.id)).state).toBe('aborted');
  expect((await f.owner.materials.receipt(r.descriptor.tenantId, r.id))?.status).toBe('deleted');
});

it('never confirms a partial ENOSPC write and replaces it on the original resumable transfer', async () => {
  const f = await fixture(),
    r = await f.prepare();
  const probe = await open(join(f.dir, 'handle-probe'), 'w');
  const prototype = Object.getPrototypeOf(probe) as FileHandle;
  const original = prototype.writeFile;
  await probe.close();
  const write = vi.spyOn(prototype, 'writeFile').mockImplementationOnce(async function (
    this: FileHandle,
    data
  ) {
    if (!(data instanceof Uint8Array)) throw new Error('expected material bytes');
    await original.call(this, data.subarray(0, 17));
    throw Object.assign(new Error('isolated disk full'), { code: 'ENOSPC' });
  });
  try {
    await expect(
      f.owner.transfers.putChunk(r.ownerId, r.id, 0, f.bytes.subarray(0, 262144))
    ).rejects.toMatchObject({ code: 'ENOSPC' });
  } finally {
    write.mockRestore();
  }
  expect(await readFile(join(f.dir, 'staging', r.id, '0.part'))).toHaveLength(17);
  expect((await f.owner.transfers.status(r.ownerId, r.id)).confirmed).toEqual([]);
  expect(await f.owner.materials.receipt(r.descriptor.tenantId, r.id)).toBeNull();
  await f.restart();
  await f.fill(r.id);
  const done = await f.owner.transfers.commit(r.ownerId, r.id, async () => {});
  expect(done.id).toBe(r.id);
  expect(done.state).toBe('committed');
  const { stream } = await f.owner.artifacts.open(r.descriptor.tenantId, done.receipt!.artifactId);
  const chunks: Uint8Array[] = [];
  for await (const chunk of stream) chunks.push(chunk);
  expect(Buffer.concat(chunks)).toEqual(f.bytes);
  await expect(readFile(join(f.dir, 'staging', r.id, '0.part'))).rejects.toThrow();
});

it('compares and normalizes offset and second-precision ISO expiresAt timestamps by epoch time', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'keeco-material-expires-'));
  const db = await SqliteDatabase.open(join(dir, 'data.sqlite'));
  cleanups.push(async () => {
    await db.close();
    await rm(dir, { recursive: true, force: true });
  });
  const localOwner = await ensureTestLocalOwner(db);
  let now = Date.parse('2026-12-09T12:00:00.500Z');
  const meta = new SqliteArtifactMetaStore(db);
  await meta.initialize();
  const refs = new SqliteArtifactReferenceIndex(db);
  await refs.initialize();
  const blobs = new FsBlobStore(join(dir, 'objects'));
  const artifacts = new ArtifactService(meta, blobs);
  const materials = new MaterialTransfer(
    artifacts,
    refs,
    { review: async () => ({ allowed: true, disposition: 'fixed-copy' }) },
    { now: () => new Date(now) }
  );
  const transfers = new ResumableMaterialTransfer(db, join(dir, 'staging'), materials, {
    now: () => new Date(now),
    availableBytes: async () => 1024 ** 3
  });
  await transfers.initialize();

  const bytes = Buffer.from('hello resumable expiry');
  const manifest = ResumableMaterialTransfer.manifest(
    {
      sourceDeviceId: newEntityId(),
      resourceId: newEntityId(),
      path: 'shared/expiry.txt',
      version: 1,
      name: 'expiry.txt',
      mediaType: 'text/plain'
    },
    bytes
  );
  const baseInput = {
    ownerId: localOwner.ownerId,
    pairingId: newEntityId(),
    grantId: newEntityId(),
    sourceId: newEntityId(),
    direction: 'incoming' as const,
    manifest,
    descriptor: {
      tenantId: newEntityId(),
      createdBy: newEntityId(),
      name: manifest.name,
      mediaType: manifest.mediaType,
      digest: manifest.digest,
      purpose: 'reference' as const,
      recipients: [localOwner.ownerId],
      retentionUntil: '2026-12-10T12:00:00.000Z'
    }
  };

  // Already expired in UTC (10:00:00Z < 12:00:00.500Z), despite lexicographically greater "+08:00" string
  await expect(
    transfers.prepare({
      ...baseInput,
      requestKey: 'expired-offset',
      expiresAt: '2026-12-09T18:00:00+08:00'
    })
  ).rejects.toMatchObject({ code: 'material_invalid', status: 400 });

  // Already expired by 500ms (12:00:00.000Z < 12:00:00.500Z), despite 'Z' > '.' lexicographically
  await expect(
    transfers.prepare({
      ...baseInput,
      requestKey: 'expired-no-ms',
      expiresAt: '2026-12-09T12:00:00Z'
    })
  ).rejects.toMatchObject({ code: 'material_invalid', status: 400 });

  // Valid future timestamp (14:00:00Z > 12:00:00.500Z), despite lexicographically smaller "-05:00" string
  const record = await transfers.prepare({
    ...baseInput,
    requestKey: 'valid-offset',
    expiresAt: '2026-12-09T09:00:00-05:00'
  });
  expect(record.expiresAt).toBe('2026-12-09T14:00:00.000Z');

  // Advances past 14:00:00Z and confirms sweep() expires the normalized SQLite row
  now = Date.parse('2026-12-09T14:00:01.000Z');
  await transfers.sweep();
  expect((await transfers.status(record.ownerId, record.id)).state).toBe('aborted');
});
