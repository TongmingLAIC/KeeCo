import { reusedUploadChunks } from './helpers/artifact-upload-chunks.js';
import { createHash, randomBytes } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import { createServer, type Server, type IncomingMessage, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { resolve } from 'node:path';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { parse as parseYaml } from 'yaml';
import { S3ObjectStore, type S3StoreConfig } from '@keeco/storage';
import {
  ArtifactService,
  InMemoryArtifactMetaStore,
  S3ArtifactBlobStore,
  blobKeyForDigest,
  type S3BlobStoreConfig
} from '@keeco/artifacts';

/**
 * Behavior tests for S3ArtifactBlobStore against an in-process fake
 * S3-compatible HTTP server (path-style). The fake implements the exact
 * subset the store uses: plain PUT/GET/HEAD/DELETE, ListObjectsV2,
 * CopyObject, and the multipart lifecycle including ListMultipartUploads +
 * AbortMultipartUpload for staging GC. Signatures are ignored — the signer
 * is pinned separately in tests/object-store-s3.test.ts.
 */
class FakeS3 {
  /** Full keys (config prefix included) → bytes. */
  readonly objects = new Map<string, Buffer>();
  readonly uploads = new Map<string, { key: string; parts: Map<number, Buffer> }>();
  readonly abortedUploads: string[] = [];
  readonly headStatuses = new Map<string, number>();
  copyCount = 0;
  copyResponse?: (res: ServerResponse, copy: () => void) => void;
  completionResponse?: (res: ServerResponse) => void;
  listUploadsResponse?: (query: URLSearchParams, res: ServerResponse) => boolean;
  failPartNumber: number | null = null;
  abortStatus: number | null = null;
  private uploadCounter = 0;
  private server: Server;

  constructor(private readonly bucket: string) {
    this.server = createServer((req, res) => {
      void this.handle(req, res).catch(() => {
        res.writeHead(500).end('<Error><Code>InternalError</Code></Error>');
      });
    });
  }

  async start(): Promise<string> {
    await new Promise<void>((resolve) => this.server.listen(0, '127.0.0.1', resolve));
    const { port } = this.server.address() as AddressInfo;
    return `http://127.0.0.1:${port}`;
  }

  async stop(): Promise<void> {
    await new Promise<void>((resolve) => this.server.close(() => resolve()));
  }

  private keyOf(url: URL): string {
    const prefix = `/${this.bucket}/`;
    const path = url.pathname.split('/').map(decodeURIComponent).join('/');
    return path.startsWith(prefix) ? path.slice(prefix.length) : '';
  }

  private async readBody(req: IncomingMessage): Promise<Buffer> {
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(Buffer.from(chunk));
    return Buffer.concat(chunks);
  }

  private xml(res: ServerResponse, status: number, body: string): void {
    res.writeHead(status, { 'content-type': 'application/xml' }).end(body);
  }

  private async handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const url = new URL(req.url ?? '/', 'http://fake');
    const key = this.keyOf(url);
    const query = url.searchParams;
    const method = req.method ?? 'GET';

    // Multipart lifecycle on an object key.
    if (key !== '' && method === 'POST' && query.has('uploads')) {
      const uploadId = `upload-${++this.uploadCounter}`;
      this.uploads.set(uploadId, { key, parts: new Map() });
      await this.readBody(req);
      this.xml(
        res,
        200,
        `<InitiateMultipartUploadResult><UploadId>${uploadId}</UploadId></InitiateMultipartUploadResult>`
      );
      return;
    }
    if (key !== '' && method === 'PUT' && query.has('uploadId') && query.has('partNumber')) {
      const upload = this.uploads.get(query.get('uploadId')!);
      const partNumber = Number(query.get('partNumber'));
      const body = await this.readBody(req);
      if (this.failPartNumber === partNumber) {
        this.xml(res, 500, '<Error><Code>InternalError</Code></Error>');
        return;
      }
      if (!upload || upload.key !== key) {
        this.xml(res, 404, '<Error><Code>NoSuchUpload</Code></Error>');
        return;
      }
      upload.parts.set(partNumber, body);
      res.writeHead(200, { etag: `"etag-${query.get('uploadId')}-${partNumber}"` }).end();
      return;
    }
    if (key !== '' && method === 'POST' && query.has('uploadId')) {
      const upload = this.uploads.get(query.get('uploadId')!);
      await this.readBody(req);
      if (!upload || upload.key !== key) {
        this.xml(res, 404, '<Error><Code>NoSuchUpload</Code></Error>');
        return;
      }
      if (this.completionResponse) return this.completionResponse(res);
      const assembled = Buffer.concat(
        [...upload.parts.entries()].sort(([a], [b]) => a - b).map(([, part]) => part)
      );
      this.objects.set(key, assembled);
      this.uploads.delete(query.get('uploadId')!);
      this.xml(
        res,
        200,
        ' \n<?xml version="1.0"?><CompleteMultipartUploadResult xmlns="http://s3.amazonaws.com/doc/2006-03-01/"><ETag>"final"</ETag></CompleteMultipartUploadResult>'
      );
      return;
    }
    if (key !== '' && method === 'DELETE' && query.has('uploadId')) {
      const uploadId = query.get('uploadId')!;
      await this.readBody(req);
      if (this.abortStatus !== null) {
        const code = this.abortStatus === 404 ? 'NoSuchUpload' : 'InternalError';
        this.xml(res, this.abortStatus, `<Error><Code>${code}</Code></Error>`);
        return;
      }
      this.uploads.delete(uploadId);
      this.abortedUploads.push(uploadId);
      res.writeHead(204).end();
      return;
    }

    // Bucket-level listings.
    if (key === '' && method === 'GET' && query.get('list-type') === '2') {
      const prefix = query.get('prefix') ?? '';
      const keys = [...this.objects.keys()].filter((k) => k.startsWith(prefix)).sort();
      this.xml(
        res,
        200,
        `<ListBucketResult>${keys.map((k) => `<Key>${k}</Key>`).join('')}<IsTruncated>false</IsTruncated></ListBucketResult>`
      );
      return;
    }
    if (key === '' && method === 'GET' && query.has('uploads')) {
      if (this.listUploadsResponse?.(query, res)) return;
      const prefix = query.get('prefix') ?? '';
      const entries = [...this.uploads.entries()].filter(([, u]) => u.key.startsWith(prefix));
      this.xml(
        res,
        200,
        `<ListMultipartUploadsResult>${entries
          .map(([id, u]) => `<Upload><Key>${u.key}</Key><UploadId>${id}</UploadId></Upload>`)
          .join('')}<IsTruncated>false</IsTruncated></ListMultipartUploadsResult>`
      );
      return;
    }

    // Object operations.
    if (key !== '' && method === 'PUT' && req.headers['x-amz-copy-source']) {
      this.copyCount += 1;
      const source = String(req.headers['x-amz-copy-source'])
        .split('/')
        .map(decodeURIComponent)
        .join('/')
        .slice(`/${this.bucket}/`.length);
      const bytes = this.objects.get(source);
      await this.readBody(req);
      if (bytes === undefined) {
        this.xml(res, 404, '<Error><Code>NoSuchKey</Code></Error>');
        return;
      }
      const copy = () => this.objects.set(key, Buffer.from(bytes));
      if (this.copyResponse) return this.copyResponse(res, copy);
      copy();
      this.xml(res, 200, '<CopyObjectResult><ETag>"copy"</ETag></CopyObjectResult>');
      return;
    }
    if (key !== '' && method === 'PUT') {
      this.objects.set(key, await this.readBody(req));
      res.writeHead(200, { etag: '"put"' }).end();
      return;
    }
    if (key !== '' && method === 'GET') {
      const bytes = this.objects.get(key);
      if (bytes === undefined) {
        this.xml(res, 404, '<Error><Code>NoSuchKey</Code></Error>');
        return;
      }
      res.writeHead(200, { 'content-length': String(bytes.byteLength) }).end(bytes);
      return;
    }
    if (key !== '' && method === 'HEAD') {
      const status = this.headStatuses.get(key);
      if (status !== undefined) {
        res.writeHead(status).end();
        return;
      }
      const bytes = this.objects.get(key);
      if (bytes) res.writeHead(200, { 'content-length': String(bytes.length) }).end();
      else res.writeHead(404).end();
      return;
    }
    if (key !== '' && method === 'DELETE') {
      this.objects.delete(key);
      await this.readBody(req);
      res.writeHead(204).end();
      return;
    }
    this.xml(res, 400, '<Error><Code>NotImplemented</Code></Error>');
  }
}

async function* chunksOf(...parts: Uint8Array[]): AsyncIterable<Uint8Array> {
  for (const part of parts) yield part;
}

async function collect(stream: AsyncIterable<Uint8Array>): Promise<Buffer> {
  const parts: Buffer[] = [];
  for await (const chunk of stream) parts.push(Buffer.from(chunk));
  return Buffer.concat(parts);
}

const sha256Hex = (data: Buffer) => createHash('sha256').update(data).digest('hex');

describe('S3ArtifactBlobStore', () => {
  const fake = new FakeS3('blob-bucket');
  let endpoint = '';
  let store: S3ArtifactBlobStore;

  beforeAll(async () => {
    endpoint = await fake.start();
    const config: S3BlobStoreConfig = {
      endpoint,
      region: 'us-east-1',
      bucket: 'blob-bucket',
      prefix: 'pfx',
      forcePathStyle: true,
      accessKeyId: 'test-ak',
      secretAccessKey: 'test-sk',
      timeoutMs: 5_000,
      // Tiny parts so the multipart path is exercised without big payloads;
      // validated YAML floors this at the provider minimum (5 MiB).
      partSizeBytes: 16
    };
    store = new S3ArtifactBlobStore(config);
  });

  afterAll(async () => {
    await fake.stop();
  });

  it('round-trips a small upload as one plain PUT, never touching multipart', async () => {
    const content = Buffer.from('small artifact bytes');
    const staged = await store.putStaging('st-small', chunksOf(content));
    expect(staged.digestHex).toBe(sha256Hex(content));
    expect(staged.sizeBytes).toBe(content.byteLength);
    expect(fake.uploads.size).toBe(0);
    expect(fake.objects.get('pfx/staging/st-small.part')?.equals(content)).toBe(true);

    const blobKey = await store.commit('st-small', staged.digestHex);
    expect(blobKey).toBe(blobKeyForDigest(staged.digestHex, 'st-small'));
    expect(await store.blobInfo(blobKey)).toEqual({ sizeBytes: content.length });
    expect(await store.blobInfo('objects/absent')).toBeNull();
    expect(fake.objects.has('pfx/staging/st-small.part')).toBe(false);
    expect((await collect(await store.openRead(blobKey))).equals(content)).toBe(true);
    expect(await store.listBlobs()).toEqual([blobKey]);
  });

  it('streams larger uploads through multipart with a final short part', async () => {
    const content = randomBytes(40); // 16 + 16 + 8 at partSizeBytes 16
    const staged = await store.putStaging(
      'st-multi',
      chunksOf(
        content.subarray(0, 7),
        content.subarray(7, 19),
        content.subarray(19, 33),
        content.subarray(33)
      )
    );
    expect(staged.digestHex).toBe(sha256Hex(content));
    expect(staged.sizeBytes).toBe(40);
    expect(fake.uploads.size).toBe(0); // completed, none pending

    const blobKey = await store.commit('st-multi', staged.digestHex);
    expect(fake.copyCount).toBeGreaterThan(0);
    expect(fake.objects.get(`pfx/${blobKey}`)?.equals(content)).toBe(true);
    expect(fake.objects.has('pfx/staging/st-multi.part')).toBe(false);
  });

  it.each([
    { transfer: 'plain PUT', body: 'abcdefgh', chunkSize: 4 },
    { transfer: 'multipart', body: '0123456789abcdefghijklmnopqrstuvwxyzABCD', chunkSize: 20 }
  ])(
    'publishes the verified bytes from a reused input buffer through $transfer',
    async ({ body, chunkSize }) => {
      const service = new ArtifactService(new InMemoryArtifactMetaStore(), store);
      const expected = Buffer.from(body);
      const digest = 'sha256:' + sha256Hex(expected);
      const { record } = await service.put({
        tenantId: 'local',
        createdBy: 'user-1',
        name: 'stream.bin',
        mediaType: 'application/octet-stream',
        expectedDigest: digest,
        content: reusedUploadChunks(expected, chunkSize)
      });
      try {
        expect(record).toMatchObject({ status: 'available', digest, sizeBytes: expected.length });
        expect(await collect((await service.open('local', record.id)).stream)).toEqual(expected);
      } finally {
        await service.remove('local', record.id);
      }
    }
  );

  it('handles payloads that are an exact multiple of the part size', async () => {
    const content = randomBytes(32); // exactly two parts, no remainder
    const staged = await store.putStaging('st-exact', chunksOf(content));
    const blobKey = await store.commit('st-exact', staged.digestHex);
    expect(fake.objects.get(`pfx/${blobKey}`)?.equals(content)).toBe(true);
  });

  it('commits a zero-byte upload via the plain-PUT path', async () => {
    const staged = await store.putStaging('st-empty', chunksOf());
    expect(staged.digestHex).toBe(sha256Hex(Buffer.alloc(0)));
    expect(staged.sizeBytes).toBe(0);
    const blobKey = await store.commit('st-empty', staged.digestHex);
    expect((await collect(await store.openRead(blobKey))).byteLength).toBe(0);
  });

  it('batches small stream chunks without quadratic Buffer.concat per chunk', async () => {
    const chunkedStore = new S3ArtifactBlobStore({
      endpoint,
      region: 'us-east-1',
      bucket: 'blob-bucket',
      prefix: 'pfx',
      forcePathStyle: true,
      accessKeyId: 'test-ak',
      secretAccessKey: 'test-sk',
      timeoutMs: 5_000,
      partSizeBytes: 64 * 1024
    });
    const content = randomBytes(200 * 1024); // 3 full 64 KiB parts + 8 KiB final part
    const concatSpy = vi.spyOn(Buffer, 'concat');
    try {
      const staged = await chunkedStore.putStaging(
        'st-many-chunks',
        reusedUploadChunks(content, 512)
      );
      expect(staged.sizeBytes).toBe(content.byteLength);
      expect(staged.digestHex).toBe(sha256Hex(content));
      // 400 incoming chunks should consolidate per part (plus server-side body reads),
      // never once per incoming chunk.
      expect(concatSpy.mock.calls.length).toBeLessThan(32);
      const blobKey = await chunkedStore.commit('st-many-chunks', staged.digestHex);
      expect((await collect(await chunkedStore.openRead(blobKey))).equals(content)).toBe(true);
    } finally {
      concatSpy.mockRestore();
    }
  });

  it('handles interleaved empty chunks and multi-part chunks cleanly', async () => {
    const content = randomBytes(53); // 3 full 16-byte parts + 5-byte tail
    async function* mixedChunks(): AsyncIterable<Uint8Array> {
      yield Buffer.alloc(0);
      yield content.subarray(0, 35); // spans >2 parts in one chunk
      yield Buffer.alloc(0);
      yield content.subarray(35, 48);
      yield Buffer.alloc(0);
      yield content.subarray(48, 53);
      yield Buffer.alloc(0);
    }
    const staged = await store.putStaging('st-mixed-chunks', mixedChunks());
    expect(staged.sizeBytes).toBe(content.byteLength);
    expect(staged.digestHex).toBe(sha256Hex(content));
    const blobKey = await store.commit('st-mixed-chunks', staged.digestHex);
    expect((await collect(await store.openRead(blobKey))).equals(content)).toBe(true);
  });

  it('keeps different publication generations separate for delayed-delete fencing', async () => {
    const content = Buffer.from('dedupe me');
    const first = await store.putStaging('st-dup-1', chunksOf(content));
    const blobKey = await store.commit('st-dup-1', first.digestHex);
    const copiesBefore = fake.copyCount;

    const second = await store.putStaging('st-dup-2', chunksOf(content));
    expect(second.digestHex).toBe(first.digestHex);
    const secondKey = await store.commit('st-dup-2', second.digestHex);
    expect(secondKey).not.toBe(blobKey);
    expect(fake.copyCount).toBe(copiesBefore + 1);
    await store.deleteBlob(blobKey);
    expect(await collect(await store.openRead(secondKey))).toEqual(content);
    expect(fake.objects.has('pfx/staging/st-dup-2.part')).toBe(false);
  });

  it.each([503, 200])(
    'publishes a fresh copy when the candidate HEAD returns %i without Content-Length',
    async (status) => {
      const service = new ArtifactService(new InMemoryArtifactMetaStore(), store);
      const bytes = Buffer.from('probe fallback');
      const put = () =>
        service.put({
          tenantId: 'local',
          createdBy: 'user',
          name: 'report',
          mediaType: 'text/plain',
          content: chunksOf(bytes)
        });
      const { record: original } = await put();
      const key = `pfx/${original.blobKey}`;
      fake.headStatuses.set(key, status);
      try {
        // An inconclusive probe during maintenance must preserve the published claim.
        await expect(service.reconcile()).rejects.toThrow(
          status === 503 ? /503/ : /Content-Length/
        );
        expect(await service.get('local', original.id)).toMatchObject({
          status: 'available',
          blobKey: original.blobKey
        });

        const { record: incoming } = await put();
        expect(incoming.status).toBe('available');
        expect(incoming.blobKey).not.toBe(original.blobKey);
        for (const id of [original.id, incoming.id]) {
          const { stream } = await service.open('local', id);
          expect(await collect(stream)).toEqual(bytes);
        }
      } finally {
        fake.headStatuses.delete(key);
        await service.close();
      }
    }
  );

  it('aborts the multipart upload when a part fails', async () => {
    fake.failPartNumber = 2;
    try {
      await expect(store.putStaging('st-fail', chunksOf(randomBytes(40)))).rejects.toThrow(
        /upload_part/
      );
    } finally {
      fake.failPartNumber = null;
    }
    expect(fake.uploads.size).toBe(0);
    expect(fake.abortedUploads.length).toBeGreaterThan(0);
  });

  it.each([false, true])(
    'retains staging and retries a broken HTTP 200 copy response (target already copied: %s)',
    async (copied) => {
      const meta = new InMemoryArtifactMetaStore();
      const service = new ArtifactService(meta, store);
      const content = Buffer.from('report');
      const input = {
        tenantId: 'local',
        createdBy: 'user-1',
        idempotencyKey: 'interrupted-copy',
        name: 'report.txt',
        mediaType: 'text/plain',
        expectedDigest: `sha256:${sha256Hex(content)}`
      };
      fake.copyResponse = (res, copy) => {
        if (copied) copy();
        // A provider may send 200 and whitespace while the copy is still running.
        res.writeHead(200, { 'content-length': 120, connection: 'close' }).end(' ');
      };
      try {
        await expect(service.put({ ...input, content: chunksOf(content) })).rejects.toThrow();
      } finally {
        delete fake.copyResponse;
      }
      const failed = await meta.findByIdempotencyKey(input.tenantId, input.idempotencyKey);
      expect(failed?.status).toBe('failed');
      expect(fake.objects.get(`pfx/staging/${failed!.id}.part`)).toEqual(content);
      expect(fake.objects.has(`pfx/${failed!.blobKey}`)).toBe(copied);
      const retry = await service.put({ ...input, content: chunksOf(content) });
      expect(retry.replayed).toBe(false);
      expect(retry.record.id).toBe(failed!.id);
      expect(retry.record.status).toBe('available');
      expect(await collect((await service.open(input.tenantId, retry.record.id)).stream)).toEqual(
        content
      );
    }
  );

  it.each([
    ['empty', ''],
    ['missing ETag', '<CompleteMultipartUploadResult/>'],
    ['truncated', '<CompleteMultipartUploadResult><ETag>"done"</ETag>'],
    [
      'error',
      '<Error xmlns="http://s3.amazonaws.com/doc/2006-03-01/"><Code>InternalError</Code></Error>'
    ],
    ['wrong operation', '<CopyObjectResult><ETag>"copy"</ETag></CopyObjectResult>']
  ])('aborts multipart on an unconfirmed HTTP 200 completion (%s)', async (label, body) => {
    fake.completionResponse = (res) => res.writeHead(200).end(body);
    const id = 'st-unconfirmed-' + label;
    const aborted = fake.abortedUploads.length;
    try {
      await expect(store.putStaging(id, chunksOf(Buffer.alloc(32)))).rejects.toThrow();
      expect(fake.abortedUploads).toHaveLength(aborted + 1);
      expect(fake.uploads.size).toBe(0);
      expect(fake.objects.has(`pfx/staging/${id}.part`)).toBe(false);
    } finally {
      delete fake.completionResponse;
    }
  });

  it('interrupts a byte read on abort and confirms release on close', async () => {
    const staged = await store.putStaging('st-read', chunksOf(randomBytes(64)));
    const blobKey = await store.commit('st-read', staged.digestHex);

    const controller = new AbortController();
    const reader = await store.openByteRead(blobKey, { signal: controller.signal });
    controller.abort();
    // The abort itself settles the read promptly: the pull ends (rejected as
    // canceled, or done) and never delivers another byte — same settlement
    // vocabulary as the filesystem backend (tests/artifact-byte-reader.test.ts).
    let deliveredAfterAbort = 0;
    await reader.next().then(
      (result) => {
        if (!result.done) deliveredAfterAbort = result.value.byteLength;
      },
      () => {
        // Rejected as canceled — an equally prompt, byte-free settlement.
      }
    );
    expect(deliveredAfterAbort).toBe(0);
    await expect(reader.close()).resolves.toBeUndefined();
    await expect(reader.close()).resolves.toBeUndefined(); // repeat-safe
    await expect(reader.next()).resolves.toMatchObject({ done: true });
  });

  it('close() without cancellation releases cleanly and settles later pulls', async () => {
    const staged = await store.putStaging('st-close', chunksOf(randomBytes(24)));
    const blobKey = await store.commit('st-close', staged.digestHex);
    const reader = await store.openByteRead(blobKey);
    await expect(reader.close()).resolves.toBeUndefined();
    await expect(reader.next()).resolves.toEqual({ done: true, value: undefined });
  });

  it('throws on reads of a missing blob', async () => {
    await expect(store.openRead('objects/00/00/missing')).rejects.toThrow(/blob not found/);
  });

  it('tolerates delete/discard of absent keys', async () => {
    await expect(store.deleteBlob('objects/00/00/absent')).resolves.toBeUndefined();
    await expect(store.discardStaging('st-absent')).resolves.toBeUndefined();
  });

  it('lists and discards BOTH interrupted-upload forms: objects and pending multiparts', async () => {
    fake.objects.set('pfx/staging/st-orphan.part', Buffer.from('leftover'));
    fake.uploads.set('upload-orphan', { key: 'pfx/staging/st-pending.part', parts: new Map() });

    const staging = await store.listStaging();
    expect(staging).toContain('st-orphan');
    expect(staging).toContain('st-pending');

    await store.discardStaging('st-pending');
    expect(fake.abortedUploads).toContain('upload-orphan');
    expect(fake.uploads.has('upload-orphan')).toBe(false);

    await store.discardStaging('st-orphan');
    expect(fake.objects.has('pfx/staging/st-orphan.part')).toBe(false);

    const after = await store.listStaging();
    expect(after).not.toContain('st-orphan');
    expect(after).not.toContain('st-pending');
  });

  it('drives the full ArtifactService lifecycle over S3 bytes', async () => {
    const service = new ArtifactService(new InMemoryArtifactMetaStore(), store);
    const content = randomBytes(48);
    const { record } = await service.put({
      tenantId: 'local',
      name: 'render.docx',
      mediaType: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
      content: chunksOf(content),
      createdBy: 'user-1',
      idempotencyKey: 'it-1'
    });
    expect(record.status).toBe('available');
    expect(record.digest).toBe(`sha256:${sha256Hex(content)}`);

    const opened = await service.open('local', record.id);
    expect((await collect(opened.stream)).equals(content)).toBe(true);

    // Idempotent replay returns the same record without re-uploading.
    const replay = await service.put({
      tenantId: 'local',
      name: 'render.docx',
      mediaType: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
      content: chunksOf(content),
      createdBy: 'user-1',
      idempotencyKey: 'it-1'
    });
    expect(replay.replayed).toBe(true);
    expect(replay.record.id).toBe(record.id);

    await service.remove('local', record.id);
    await expect(service.open('local', record.id)).rejects.toThrow(/deleted/);
    expect(fake.objects.has(`pfx/${record.blobKey}`)).toBe(false);
  });

  it('normalizes trailing-slash path-style endpoints and redundant prefix slashes', async () => {
    const normalizedStore = new S3ArtifactBlobStore({
      endpoint: `${endpoint}/`,
      region: 'us-east-1',
      bucket: 'blob-bucket',
      prefix: 'pfx-norm//',
      forcePathStyle: true,
      accessKeyId: 'test-ak',
      secretAccessKey: 'test-sk',
      timeoutMs: 5_000,
      partSizeBytes: 16
    });
    const content = Buffer.from('trailing-slash-endpoint-payload');
    const staged = await normalizedStore.putStaging('st-norm', chunksOf(content));
    expect(await normalizedStore.listStaging()).toContain('st-norm');
    const blobKey = await normalizedStore.commit('st-norm', staged.digestHex);
    expect(fake.objects.has(`pfx-norm/${blobKey}`)).toBe(true);
    expect(await normalizedStore.listBlobs()).toContain(blobKey);
    expect((await collect(await normalizedStore.openRead(blobKey))).equals(content)).toBe(true);
    await normalizedStore.deleteBlob(blobKey);
    expect(fake.objects.has(`pfx-norm/${blobKey}`)).toBe(false);
  });

  it('supports an empty prefix without inserting a leading slash', async () => {
    const rootStore = new S3ArtifactBlobStore({
      endpoint,
      region: 'us-east-1',
      bucket: 'blob-bucket',
      prefix: '',
      forcePathStyle: true,
      accessKeyId: 'test-ak',
      secretAccessKey: 'test-sk',
      timeoutMs: 5_000,
      partSizeBytes: 16
    });
    const content = Buffer.from('bucket-root-payload');
    const staged = await rootStore.putStaging('st-root', chunksOf(content));
    expect(fake.objects.has('staging/st-root.part')).toBe(true);
    expect(await rootStore.listStaging()).toContain('st-root');
    const blobKey = await rootStore.commit('st-root', staged.digestHex);
    expect(fake.objects.has(blobKey)).toBe(true);
    expect(await rootStore.listBlobs()).toContain(blobKey);
    await rootStore.deleteBlob(blobKey);
  });

  it('XML-decodes multipart upload pagination markers across pages', async () => {
    const seenMarkers: { keyMarker: string | null; uploadIdMarker: string | null }[] = [];
    fake.listUploadsResponse = (query, res) => {
      const keyMarker = query.get('key-marker');
      const uploadIdMarker = query.get('upload-id-marker');
      seenMarkers.push({ keyMarker, uploadIdMarker });
      if (!keyMarker) {
        res
          .writeHead(200, { 'content-type': 'application/xml' })
          .end(
            '<ListMultipartUploadsResult>' +
              '<Upload><Key>pfx/staging/st-page1&amp;a.part</Key><UploadId>up&amp;1</UploadId></Upload>' +
              '<IsTruncated>true</IsTruncated>' +
              '<NextKeyMarker>pfx/staging/st-page1&amp;a.part</NextKeyMarker>' +
              '<NextUploadIdMarker>up&amp;1</NextUploadIdMarker>' +
              '</ListMultipartUploadsResult>'
          );
        return true;
      }
      if (keyMarker === 'pfx/staging/st-page1&a.part' && uploadIdMarker === 'up&1') {
        res
          .writeHead(200, { 'content-type': 'application/xml' })
          .end(
            '<ListMultipartUploadsResult>' +
              '<Upload><Key>pfx/staging/st-page2.part</Key><UploadId>up-2</UploadId></Upload>' +
              '<IsTruncated>false</IsTruncated>' +
              '</ListMultipartUploadsResult>'
          );
        return true;
      }
      res
        .writeHead(400, { 'content-type': 'application/xml' })
        .end('<Error><Code>InvalidArgument</Code></Error>');
      return true;
    };
    try {
      const listed = await store.listStaging();
      expect(listed).toContain('st-page1&a');
      expect(listed).toContain('st-page2');
      expect(seenMarkers[1]).toEqual({
        keyMarker: 'pfx/staging/st-page1&a.part',
        uploadIdMarker: 'up&1'
      });
    } finally {
      delete fake.listUploadsResponse;
    }
  });

  it('XML-decodes &apos; and numeric character references in pagination markers and keys', async () => {
    const seenMarkers: { keyMarker: string | null; uploadIdMarker: string | null }[] = [];
    fake.listUploadsResponse = (query, res) => {
      const keyMarker = query.get('key-marker');
      const uploadIdMarker = query.get('upload-id-marker');
      seenMarkers.push({ keyMarker, uploadIdMarker });
      if (!keyMarker) {
        res
          .writeHead(200, { 'content-type': 'application/xml' })
          .end(
            '<ListMultipartUploadsResult>' +
              '<Upload><Key>pfx/staging/st&apos;1&#x2B;a.part</Key><UploadId>up&#43;1&apos;x</UploadId></Upload>' +
              '<IsTruncated>true</IsTruncated>' +
              '<NextKeyMarker>pfx/staging/st&apos;1&#x2B;a.part</NextKeyMarker>' +
              '<NextUploadIdMarker>up&#43;1&apos;x</NextUploadIdMarker>' +
              '</ListMultipartUploadsResult>'
          );
        return true;
      }
      if (keyMarker === "pfx/staging/st'1+a.part" && uploadIdMarker === "up+1'x") {
        res
          .writeHead(200, { 'content-type': 'application/xml' })
          .end(
            '<ListMultipartUploadsResult>' +
              '<Upload><Key>pfx/staging/st-next.part</Key><UploadId>up-2</UploadId></Upload>' +
              '<IsTruncated>false</IsTruncated>' +
              '</ListMultipartUploadsResult>'
          );
        return true;
      }
      res
        .writeHead(400, { 'content-type': 'application/xml' })
        .end('<Error><Code>InvalidArgument</Code></Error>');
      return true;
    };
    try {
      const listed = await store.listStaging();
      expect(listed).toContain("st'1+a");
      expect(listed).toContain('st-next');
      expect(seenMarkers[1]).toEqual({
        keyMarker: "pfx/staging/st'1+a.part",
        uploadIdMarker: "up+1'x"
      });
    } finally {
      delete fake.listUploadsResponse;
    }
  });

  it('deduplicates staging ids in scanStaging when both a staging object and multipart upload exist', async () => {
    fake.objects.set('pfx/staging/st-dup.part', Buffer.from('staged'));
    fake.uploads.set('up-dup-1', { key: 'pfx/staging/st-dup.part', parts: new Map() });
    fake.uploads.set('up-dup-2', { key: 'pfx/staging/st-dup.part', parts: new Map() });
    try {
      const scanned: string[] = [];
      for await (const id of store.scanStaging()) scanned.push(id);
      expect(scanned).toEqual(['st-dup']);
    } finally {
      fake.objects.delete('pfx/staging/st-dup.part');
      fake.uploads.delete('up-dup-1');
      fake.uploads.delete('up-dup-2');
    }
  });

  it('propagates non-404 S3 errors when discardStaging fails to abort a pending multipart upload', async () => {
    fake.objects.set('pfx/staging/st-abort-err.part', Buffer.from('staged'));
    fake.uploads.set('up-fail', { key: 'pfx/staging/st-abort-err.part', parts: new Map() });
    try {
      fake.abortStatus = 500;
      await expect(store.discardStaging('st-abort-err')).rejects.toThrow(
        /S3 abort_multipart_upload failed: InternalError \(HTTP 500\)/
      );
      expect(fake.uploads.has('up-fail')).toBe(true);
      // Staged object cleanup still ran despite the multipart abort failure.
      expect(fake.objects.has('pfx/staging/st-abort-err.part')).toBe(false);

      // 404 NoSuchUpload remains idempotent (upload already gone on S3).
      fake.abortStatus = 404;
      await expect(store.discardStaging('st-abort-err')).resolves.toBeUndefined();
    } finally {
      fake.abortStatus = null;
      fake.objects.delete('pfx/staging/st-abort-err.part');
      fake.uploads.delete('up-fail');
    }
  });

  it('refuses HTTP redirects without following to the redirect target', async () => {
    let targetHits = 0;
    const targetServer = createServer((_req, res) => {
      targetHits += 1;
      res.writeHead(200).end('should-not-be-fetched');
    });
    await new Promise<void>((r) => targetServer.listen(0, '127.0.0.1', r));
    const targetPort = (targetServer.address() as AddressInfo).port;

    const redirectServer = createServer((_req, res) => {
      res.writeHead(302, { location: `http://127.0.0.1:${targetPort}/redirected` }).end();
    });
    await new Promise<void>((r) => redirectServer.listen(0, '127.0.0.1', r));
    const redirectPort = (redirectServer.address() as AddressInfo).port;

    const redirectStore = new S3ArtifactBlobStore({
      endpoint: `http://127.0.0.1:${redirectPort}`,
      region: 'us-east-1',
      bucket: 'blob-bucket',
      prefix: 'pfx',
      forcePathStyle: true,
      accessKeyId: 'test-ak',
      secretAccessKey: 'test-sk',
      timeoutMs: 5_000,
      partSizeBytes: 16
    });
    try {
      await expect(redirectStore.openRead('objects/ab/cd/item')).rejects.toThrow(/redirect/i);
      await expect(redirectStore.blobInfo('objects/ab/cd/item')).rejects.toThrow(/redirect/i);
      await expect(
        redirectStore.putStaging('st-redir', chunksOf(Buffer.from('hi')))
      ).rejects.toThrow(/redirect/i);
      expect(targetHits).toBe(0);
    } finally {
      await new Promise<void>((r) => redirectServer.close(() => r()));
      await new Promise<void>((r) => targetServer.close(() => r()));
    }
  });

  it('XML-escapes part ETags containing XML metacharacters in CompleteMultipartUpload', async () => {
    let capturedCompleteXml = '';
    const xmlServer = createServer(async (req, res) => {
      const url = new URL(req.url ?? '/', 'http://127.0.0.1');
      const chunks: Buffer[] = [];
      for await (const c of req) chunks.push(Buffer.from(c));
      const body = Buffer.concat(chunks).toString('utf8');
      if (req.method === 'POST' && url.searchParams.has('uploads')) {
        res
          .writeHead(200, { 'content-type': 'application/xml' })
          .end(
            '<InitiateMultipartUploadResult><UploadId>up-xml</UploadId></InitiateMultipartUploadResult>'
          );
        return;
      }
      if (req.method === 'PUT' && url.searchParams.get('uploadId') === 'up-xml') {
        res.writeHead(200, { etag: '"etag&<tag>1"' }).end();
        return;
      }
      if (req.method === 'POST' && url.searchParams.get('uploadId') === 'up-xml') {
        capturedCompleteXml = body;
        res
          .writeHead(200, { 'content-type': 'application/xml' })
          .end(
            '<CompleteMultipartUploadResult><ETag>"done"</ETag></CompleteMultipartUploadResult>'
          );
        return;
      }
      res.writeHead(404).end();
    });
    await new Promise<void>((r) => xmlServer.listen(0, '127.0.0.1', r));
    const xmlPort = (xmlServer.address() as AddressInfo).port;
    const xmlStore = new S3ArtifactBlobStore({
      endpoint: `http://127.0.0.1:${xmlPort}`,
      region: 'us-east-1',
      bucket: 'blob-bucket',
      prefix: 'pfx',
      forcePathStyle: true,
      accessKeyId: 'test-ak',
      secretAccessKey: 'test-sk',
      timeoutMs: 5_000,
      partSizeBytes: 8
    });
    try {
      await xmlStore.putStaging('st-xml-etag', chunksOf(Buffer.from('0123456789abcdef')));
      expect(capturedCompleteXml).not.toContain('<tag>');
      expect(capturedCompleteXml).toContain('"etag&amp;&lt;tag&gt;1"');
    } finally {
      await new Promise<void>((r) => xmlServer.close(() => r()));
    }
  });

  it('rejects unsafe endpoint, bucket, and timeoutMs values in constructor', () => {
    const valid: S3BlobStoreConfig = {
      endpoint,
      region: 'us-east-1',
      bucket: 'blob-bucket',
      prefix: 'pfx',
      forcePathStyle: true,
      accessKeyId: 'test-ak',
      secretAccessKey: 'test-sk',
      timeoutMs: 5_000,
      partSizeBytes: 16
    };
    expect(() => new S3ArtifactBlobStore({ ...valid, endpoint: 'ftp://127.0.0.1:9000' })).toThrow(
      /endpoint/i
    );
    expect(
      () => new S3ArtifactBlobStore({ ...valid, endpoint: 'http://user:pass@127.0.0.1:9000' })
    ).toThrow(/endpoint/i);
    expect(
      () => new S3ArtifactBlobStore({ ...valid, endpoint: 'http://127.0.0.1:9000/?a=1' })
    ).toThrow(/endpoint/i);
    expect(() => new S3ArtifactBlobStore({ ...valid, bucket: 'evil.com@' })).toThrow(/bucket/i);
    expect(() => new S3ArtifactBlobStore({ ...valid, bucket: 'bad/bucket' })).toThrow(/bucket/i);
    expect(() => new S3ArtifactBlobStore({ ...valid, timeoutMs: 0 })).toThrow(/timeoutMs/i);
    expect(() => new S3ArtifactBlobStore({ ...valid, timeoutMs: Number.NaN })).toThrow(
      /timeoutMs/i
    );
  });

  it('fails closed on repeated ListObjectsV2 continuation tokens and ListMultipartUploads markers', async () => {
    let listObjectsCalls = 0;
    let listUploadsCalls = 0;
    const stuckServer = createServer((req, res) => {
      const url = new URL(req.url ?? '/', 'http://127.0.0.1');
      if (url.searchParams.get('list-type') === '2') {
        listObjectsCalls += 1;
        res
          .writeHead(200, { 'content-type': 'application/xml' })
          .end(
            '<ListBucketResult><IsTruncated>true</IsTruncated>' +
              '<NextContinuationToken>same-tok</NextContinuationToken>' +
              '<Contents><Key>pfx/objects/aa/bb/k1</Key></Contents></ListBucketResult>'
          );
        return;
      }
      if (url.searchParams.has('uploads')) {
        listUploadsCalls += 1;
        res
          .writeHead(200, { 'content-type': 'application/xml' })
          .end(
            '<ListMultipartUploadsResult><IsTruncated>true</IsTruncated>' +
              '<NextKeyMarker>pfx/staging/a.part</NextKeyMarker>' +
              '<NextUploadIdMarker>up-same</NextUploadIdMarker>' +
              '<Upload><Key>pfx/staging/a.part</Key><UploadId>up-same</UploadId></Upload>' +
              '</ListMultipartUploadsResult>'
          );
        return;
      }
      res.writeHead(404).end();
    });
    await new Promise<void>((r) => stuckServer.listen(0, '127.0.0.1', r));
    const stuckPort = (stuckServer.address() as AddressInfo).port;
    const stuckStore = new S3ArtifactBlobStore({
      endpoint: `http://127.0.0.1:${stuckPort}`,
      region: 'us-east-1',
      bucket: 'blob-bucket',
      prefix: 'pfx',
      forcePathStyle: true,
      accessKeyId: 'test-ak',
      secretAccessKey: 'test-sk',
      timeoutMs: 5_000,
      partSizeBytes: 16
    });
    try {
      await expect(stuckStore.listBlobs()).rejects.toThrow(/repeated continuation token/i);
      expect(listObjectsCalls).toBe(2);
      await expect(stuckStore.discardStaging('a')).rejects.toThrow(/repeated.*marker/i);
      expect(listUploadsCalls).toBe(2);
    } finally {
      await new Promise<void>((r) => stuckServer.close(() => r()));
    }
  });
});

/**
 * Live round-trip against a real S3-compatible endpoint (RustFS via
 * deploy/compose.yaml, or Alibaba Cloud OSS). EXECUTED ONLY when
 * .local/object-store.yaml exists (root/operator provides it, gitignored);
 * skipped everywhere else. The connection comes from the same `archive`
 * section as the trace-archive live test, with the prefix overridden to a
 * unique per-run namespace — artifact live tests never touch trace keys, and
 * every key they create is deleted afterwards.
 */
const STORE_CONFIG = resolve('.local/object-store.yaml');
const describeLive = existsSync(STORE_CONFIG) ? describe : describe.skip;
const LIVE_PART_SIZE = 5_242_880; // provider floor for non-final parts: 5 MiB

describeLive('S3ArtifactBlobStore live round-trip', () => {
  let store: S3ArtifactBlobStore | null = null;

  beforeAll(async () => {
    const base = parseYaml(readFileSync(STORE_CONFIG, 'utf8'))['archive'] as S3StoreConfig;
    const config: S3BlobStoreConfig = {
      ...base,
      prefix: `artifacts-live-${randomBytes(4).toString('hex')}`,
      partSizeBytes: LIVE_PART_SIZE
    };
    const probe = new S3ObjectStore(base);
    try {
      await probe.ensureBucket();
      await probe.put('.connectivity-probe', Buffer.from('ok'));
      await probe.delete('.connectivity-probe');
      store = new S3ArtifactBlobStore(config);
    } catch {
      store = null; // endpoint not reachable in this environment: skip
    }
  }, 30_000);

  it('small upload: plain-PUT round trip, dedupe and confirmed byte-reader release', async (ctx) => {
    if (!store) ctx.skip();
    const content = randomBytes(64 * 1024);
    const created: string[] = [];
    try {
      const staged = await store!.putStaging('live-small', reusedUploadChunks(content, 8 * 1024));
      const blobKey = await store!.commit('live-small', staged.digestHex);
      created.push(blobKey);
      expect((await collect(await store!.openRead(blobKey))).equals(content)).toBe(true);

      // Service-level dedupe shares live generations; direct commits stay distinct.
      const again = await store!.putStaging('live-small-2', chunksOf(content));
      const secondKey = await store!.commit('live-small-2', again.digestHex);
      created.push(secondKey);
      expect(secondKey).not.toBe(blobKey);

      const reader = await store!.openByteRead(blobKey);
      let read = 0;
      for (;;) {
        const next = await reader.next();
        if (next.done) break;
        read += next.value.byteLength;
      }
      expect(read).toBe(content.byteLength);
      await expect(reader.close()).resolves.toBeUndefined();
    } finally {
      for (const key of created) await store!.deleteBlob(key).catch(() => {});
      await store!.discardStaging('live-small').catch(() => {});
      await store!.discardStaging('live-small-2').catch(() => {});
    }
  }, 60_000);

  it('multipart upload above the provider part floor round-trips byte-exact', async (ctx) => {
    if (!store) ctx.skip();
    // 12 MiB → two full 5 MiB parts + a 2 MiB final part.
    const content = randomBytes(12 * 1024 * 1024);
    let blobKey: string | null = null;
    try {
      const staged = await store!.putStaging(
        'live-multi',
        reusedUploadChunks(content, 1024 * 1024)
      );
      expect(staged.digestHex).toBe(sha256Hex(content));
      expect(staged.sizeBytes).toBe(content.byteLength);
      blobKey = await store!.commit('live-multi', staged.digestHex);
      expect((await collect(await store!.openRead(blobKey))).equals(content)).toBe(true);
      expect(await store!.listBlobs()).toEqual([blobKey]);
      expect(await store!.listStaging()).toEqual([]);
    } finally {
      if (blobKey !== null) await store!.deleteBlob(blobKey).catch(() => {});
      await store!.discardStaging('live-multi').catch(() => {});
    }
  }, 120_000);
});
