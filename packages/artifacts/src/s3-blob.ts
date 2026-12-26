import { DOMParser } from '@xmldom/xmldom';
import { createHash } from 'node:crypto';
import { Readable } from 'node:stream';
import type { ReadableStream } from 'node:stream/web';
import {
  encodeKeyPath,
  signRequestV4,
  uriEncode,
  type S3StoreConfig,
  type SigV4Credentials
} from '@keeco/storage';
import {
  blobKeyForDigest,
  byteReaderFromStream,
  stagingKeyForId,
  type ArtifactBlobStore,
  type ArtifactByteReader,
  type ByteReadContext,
  type StagingResult
} from './blob.js';

const MAX_LIST_PAGES = 100;
const DEFAULT_PART_SIZE_BYTES = 8 * 1024 * 1024;

export interface S3BlobStoreConfig extends S3StoreConfig {
  /**
   * Multipart part size in bytes (default 8 MiB). Real providers reject
   * non-final parts below 5 MiB; the validated YAML schema enforces that
   * floor. Smaller values exist so tests can exercise the multipart path
   * against in-process fakes.
   */
  readonly partSizeBytes?: number;
}

interface CompletedPart {
  readonly partNumber: number;
  readonly etag: string;
}

interface PendingUpload {
  /** Logical key (config prefix stripped). */
  readonly key: string;
  readonly uploadId: string;
}

/**
 * ArtifactBlobStore over S3-compatible object storage (RustFS / Alibaba
 * Cloud OSS) — the object-storage adapter the BlobStore port was designed
 * for. Reuses the in-repo SigV4 signer from @keeco/storage (KeeCo adds no
 * SDKs); the thin request plumbing below mirrors S3ObjectStore's, extended
 * with the streaming surface the Buffer-oriented ObjectStore port
 * deliberately does not expose:
 *
 *  - putStaging streams through Multipart Upload (single plain PUT below one
 *    part, which also covers zero-byte uploads multipart cannot represent),
 *    hashing bytes as they pass; any failure aborts the upload;
 *  - commit is HEAD (content-addressed dedupe) + CopyObject + Delete. S3 has
 *    no rename, but content addressing makes this safe: identical digests
 *    address one key, so a copied-then-deleted promotion is idempotent under
 *    concurrent commits. CopyObject is server-side and bounded by provider
 *    object size limits (5 GiB single-copy — far beyond artifact bounds);
 *  - openByteRead wraps the response body in the SAME confirmed-release
 *    reader as the filesystem backend; the request timeout covers headers
 *    only, so long caller-paced reads are not killed mid-stream;
 *  - listStaging/discardStaging see BOTH forms of an interrupted upload: a
 *    completed staging object and a pending multipart upload (aborted via
 *    ListMultipartUploads + AbortMultipartUpload), keeping
 *    ArtifactService.collectGarbage semantics intact.
 *
 * Keys stay internal (`staging/<id>.part`, `objects/ab/cd/<hex>`); the store
 * owns bucket/prefix addressing. Credentials come from validated YAML and
 * are never logged.
 */
export class S3ArtifactBlobStore implements ArtifactBlobStore {
  private readonly endpointUrl: URL;
  private readonly partSizeBytes: number;

  constructor(private readonly config: S3BlobStoreConfig) {
    this.endpointUrl = new URL(config.endpoint);
    if (this.endpointUrl.protocol !== 'http:' && this.endpointUrl.protocol !== 'https:') {
      throw new Error('S3 endpoint must use http or https');
    }
    if (this.endpointUrl.username || this.endpointUrl.password) {
      throw new Error('S3 endpoint must not embed credentials');
    }
    if (this.endpointUrl.search || this.endpointUrl.hash) {
      throw new Error('S3 endpoint must not carry query parameters or fragments');
    }
    if (this.endpointUrl.pathname !== '/' && this.endpointUrl.pathname !== '') {
      throw new Error('S3 endpoint must not carry a path');
    }
    if (!/^[a-z0-9][a-z0-9.-]{1,61}[a-z0-9]$/.test(config.bucket) || config.bucket.includes('..')) {
      throw new Error('S3 bucket must be a valid DNS-safe bucket name');
    }
    if (!Number.isSafeInteger(config.timeoutMs) || config.timeoutMs < 1) {
      throw new Error('S3 timeoutMs must be a positive integer');
    }
    this.partSizeBytes = config.partSizeBytes ?? DEFAULT_PART_SIZE_BYTES;
    if (!Number.isInteger(this.partSizeBytes) || this.partSizeBytes < 1) {
      throw new Error('S3 partSizeBytes must be a positive integer');
    }
  }

  async putStaging(stagingId: string, content: AsyncIterable<Uint8Array>): Promise<StagingResult> {
    const key = stagingKeyForId(stagingId);
    const hash = createHash('sha256');
    let sizeBytes = 0;
    let chunks: Buffer[] = [];
    let bufferedBytes = 0;
    let uploadId: string | null = null;
    const parts: CompletedPart[] = [];
    const flushBuffered = (): Buffer => {
      if (bufferedBytes === 0) return Buffer.alloc(0);
      const merged = chunks.length === 1 ? chunks[0]! : Buffer.concat(chunks, bufferedBytes);
      chunks = [];
      bufferedBytes = 0;
      return merged;
    };
    try {
      for await (const chunk of content) {
        if (chunk.byteLength === 0) continue;
        hash.update(chunk);
        sizeBytes += chunk.byteLength;
        // Copy incoming chunks so callers that reuse a single scratch buffer
        // cannot overwrite buffered bytes before a part is uploaded.
        chunks.push(Buffer.from(chunk));
        bufferedBytes += chunk.byteLength;
        if (bufferedBytes >= this.partSizeBytes) {
          let pending = flushBuffered();
          while (pending.byteLength >= this.partSizeBytes) {
            uploadId ??= await this.createMultipartUpload(key);
            parts.push(
              await this.uploadPart(
                key,
                uploadId,
                parts.length + 1,
                pending.subarray(0, this.partSizeBytes)
              )
            );
            pending = pending.subarray(this.partSizeBytes);
          }
          if (pending.byteLength > 0) {
            // Detach the remainder from the larger part buffer so it can be GC'd.
            chunks.push(Buffer.from(pending));
            bufferedBytes = pending.byteLength;
          }
        }
      }
      const remaining = flushBuffered();
      if (uploadId === null) {
        // Below one part (or zero bytes): a plain PUT — multipart is never
        // started, so nothing can leak on the provider.
        await this.putObject(key, remaining);
      } else {
        if (remaining.byteLength > 0) {
          parts.push(await this.uploadPart(key, uploadId, parts.length + 1, remaining));
        }
        await this.completeMultipartUpload(key, uploadId, parts);
      }
    } catch (error) {
      if (uploadId !== null) await this.abortMultipartUpload(key, uploadId).catch(() => {});
      throw error;
    }
    return { digestHex: hash.digest('hex'), sizeBytes };
  }

  async commit(stagingId: string, digestHex: string): Promise<string> {
    const stagingKey = stagingKeyForId(stagingId);
    const blobKey = blobKeyForDigest(digestHex, stagingId);
    if (await this.headObject(blobKey)) {
      // Content-addressed dedupe: identical bytes already committed — drop
      // the staging object, mirroring FsBlobStore's existing-target branch.
      await this.deleteObject(stagingKey);
      return blobKey;
    }
    await this.copyObject(stagingKey, blobKey);
    await this.deleteObject(stagingKey);
    return blobKey;
  }

  async openRead(blobKey: string): Promise<AsyncIterable<Uint8Array>> {
    return this.getObjectStream(blobKey);
  }

  async openByteRead(blobKey: string, context: ByteReadContext = {}): Promise<ArtifactByteReader> {
    const stream = await this.getObjectStream(blobKey);
    return byteReaderFromStream(stream, context.signal ?? null);
  }

  async deleteBlob(blobKey: string): Promise<void> {
    await this.deleteObject(blobKey);
  }

  async discardStaging(stagingId: string): Promise<void> {
    const key = stagingKeyForId(stagingId);
    const errors: unknown[] = [];
    for (const upload of await this.listMultipartUploads(key)) {
      if (upload.key === key) {
        try {
          await this.abortMultipartUpload(key, upload.uploadId);
        } catch (error) {
          errors.push(error);
        }
      }
    }
    try {
      await this.deleteObject(key);
    } catch (error) {
      errors.push(error);
    }
    if (errors.length === 1) throw errors[0];
    if (errors.length > 1) {
      throw new AggregateError(errors, `S3 discardStaging failed for ${stagingId}`);
    }
  }

  async listStaging(): Promise<string[]> {
    const staged = (await this.listKeys('staging/'))
      .filter((key) => key.endsWith('.part'))
      .map((key) => key.slice('staging/'.length, -'.part'.length));
    const uploading = (await this.listMultipartUploads('staging/'))
      .filter((upload) => upload.key.endsWith('.part'))
      .map((upload) => upload.key.slice('staging/'.length, -'.part'.length));
    return [...new Set([...staged, ...uploading])].sort();
  }

  async listBlobs(): Promise<string[]> {
    return this.listKeys('objects/');
  }

  // --- object operations -------------------------------------------------

  private async putObject(key: string, body: Buffer): Promise<void> {
    const response = await this.request(
      'PUT',
      this.objectUrl(this.fullKey(key)),
      undefined,
      body,
      {}
    );
    if (response.ok) {
      await response.arrayBuffer().catch(() => {});
      return;
    }
    throw await this.error('put', key, response);
  }

  private async getObjectStream(key: string): Promise<Readable> {
    const response = await this.requestStream(
      'GET',
      this.objectUrl(this.fullKey(key)),
      undefined,
      Buffer.alloc(0),
      {}
    );
    if (response.status === 404) {
      await response.arrayBuffer().catch(() => {});
      throw new Error(`blob not found: ${key}`);
    }
    if (!response.ok) throw await this.error('get', key, response);
    if (response.body === null) throw new Error(`S3 get returned no body: ${key}`);
    return Readable.fromWeb(response.body as unknown as ReadableStream<Uint8Array>);
  }

  async blobInfo(key: string): Promise<{ sizeBytes: number } | null> {
    const response = await this.headObject(key);
    if (!response) return null;
    const length = response.headers.get('content-length');
    const sizeBytes = Number(length);
    if (!length || !Number.isSafeInteger(sizeBytes) || sizeBytes < 0)
      throw new Error('S3 head returned an invalid Content-Length');
    return { sizeBytes };
  }

  private async headObject(key: string): Promise<Response | null> {
    const response = await this.request(
      'HEAD',
      this.objectUrl(this.fullKey(key)),
      undefined,
      Buffer.alloc(0),
      {}
    );
    if (response.ok) return response;
    if (response.status === 404) return null;
    throw await this.error('head', key, response);
  }

  private async deleteObject(key: string): Promise<void> {
    const response = await this.request(
      'DELETE',
      this.objectUrl(this.fullKey(key)),
      undefined,
      Buffer.alloc(0),
      {}
    );
    if (response.ok || response.status === 404) {
      await response.arrayBuffer().catch(() => {});
      return;
    }
    throw await this.error('delete', key, response);
  }

  private async copyObject(sourceKey: string, targetKey: string): Promise<void> {
    const source = `/${this.config.bucket}/${encodeKeyPath(this.fullKey(sourceKey))}`;
    const response = await this.request(
      'PUT',
      this.objectUrl(this.fullKey(targetKey)),
      undefined,
      Buffer.alloc(0),
      { 'x-amz-copy-source': source }
    );
    await confirmS3Result(response, 'CopyObject');
  }

  // --- multipart upload --------------------------------------------------

  private async createMultipartUpload(key: string): Promise<string> {
    const response = await this.request(
      'POST',
      this.objectUrl(this.fullKey(key)),
      { uploads: '' },
      Buffer.alloc(0),
      {}
    );
    if (!response.ok) throw await this.error('create_multipart_upload', key, response);
    const text = await response.text();
    const uploadId = /<UploadId>([^<]+)<\/UploadId>/.exec(text)?.[1];
    if (!uploadId) throw new Error('S3 create_multipart_upload returned no UploadId');
    return decodeXmlEntities(uploadId);
  }

  private async uploadPart(
    key: string,
    uploadId: string,
    partNumber: number,
    part: Buffer
  ): Promise<CompletedPart> {
    const response = await this.request(
      'PUT',
      this.objectUrl(this.fullKey(key)),
      { partNumber: String(partNumber), uploadId },
      part,
      {}
    );
    if (!response.ok) throw await this.error('upload_part', key, response);
    const etag = response.headers.get('etag');
    await response.arrayBuffer().catch(() => {});
    if (etag === null) throw new Error('S3 upload_part returned no ETag');
    return { partNumber, etag };
  }

  private async completeMultipartUpload(
    key: string,
    uploadId: string,
    parts: readonly CompletedPart[]
  ): Promise<void> {
    const xml =
      '<CompleteMultipartUpload xmlns="http://s3.amazonaws.com/doc/2006-03-01/">' +
      parts
        .map(
          (part) =>
            `<Part><ETag>${escapeXml(part.etag)}</ETag><PartNumber>${part.partNumber}</PartNumber></Part>`
        )
        .join('') +
      '</CompleteMultipartUpload>';
    const response = await this.request(
      'POST',
      this.objectUrl(this.fullKey(key)),
      { uploadId },
      Buffer.from(xml, 'utf8'),
      { 'content-type': 'application/xml' }
    );
    await confirmS3Result(response, 'CompleteMultipartUpload');
  }

  private async abortMultipartUpload(key: string, uploadId: string): Promise<void> {
    const response = await this.request(
      'DELETE',
      this.objectUrl(this.fullKey(key)),
      { uploadId },
      Buffer.alloc(0),
      {}
    );
    if (response.ok || response.status === 404) {
      await response.arrayBuffer().catch(() => {});
      return;
    }
    throw await this.error('abort_multipart_upload', key, response);
  }

  // --- listing -----------------------------------------------------------

  /** All logical keys (config prefix stripped) under a logical prefix. */
  private async listKeys(logicalPrefix: string): Promise<string[]> {
    const out: string[] = [];
    for await (const key of this.iterateKeys(logicalPrefix)) out.push(key);
    return out.sort();
  }
  async *scanBlobs(): AsyncGenerator<string> {
    yield* this.iterateKeys('objects/');
  }
  async *scanStaging(): AsyncGenerator<string> {
    const seen = new Set<string>();
    for await (const key of this.iterateKeys('staging/')) {
      if (!key.endsWith('.part')) continue;
      const id = key.slice(8, -5);
      if (seen.has(id)) continue;
      seen.add(id);
      yield id;
    }
    for await (const upload of this.iterateMultipartUploads('staging/')) {
      if (!upload.key.endsWith('.part')) continue;
      const id = upload.key.slice(8, -5);
      if (seen.has(id)) continue;
      seen.add(id);
      yield id;
    }
  }
  private async *iterateKeys(logicalPrefix: string): AsyncGenerator<string> {
    const storePrefix = this.normalizedPrefix();
    const strip = storePrefix ? `${storePrefix}/` : '';
    let continuationToken: string | undefined;
    const seenTokens = new Set<string>();
    for (let page = 0; page < MAX_LIST_PAGES; page += 1) {
      const query: Record<string, string> = {
        'list-type': '2',
        'max-keys': '200',
        prefix: strip + logicalPrefix
      };
      if (continuationToken) query['continuation-token'] = continuationToken;
      const response = await this.request('GET', this.bucketUrl(), query, Buffer.alloc(0), {});
      if (!response.ok) throw await this.error('list', logicalPrefix, response);
      const text = await response.text();
      for (const match of text.matchAll(/<Key>([^<]+)<\/Key>/g)) {
        const key = decodeXmlEntities(match[1]!);
        yield strip && key.startsWith(strip) ? key.slice(strip.length) : key;
      }
      const truncated = /<IsTruncated>true<\/IsTruncated>/.test(text);
      const token = /<NextContinuationToken>([^<]+)<\/NextContinuationToken>/.exec(text)?.[1];
      if (!truncated) return;
      if (!token) throw new Error('S3 list truncated without a continuation token');
      const nextToken = decodeXmlEntities(token);
      if (seenTokens.has(nextToken)) {
        throw new Error('S3 list returned a repeated continuation token');
      }
      seenTokens.add(nextToken);
      continuationToken = nextToken;
    }
    throw new Error(`S3 list exceeded ${MAX_LIST_PAGES} pages`);
  }

  /** Pending multipart uploads under a logical prefix (for staging GC). */
  private async listMultipartUploads(logicalPrefix: string): Promise<PendingUpload[]> {
    const out: PendingUpload[] = [];
    for await (const upload of this.iterateMultipartUploads(logicalPrefix)) out.push(upload);
    return out;
  }
  private async *iterateMultipartUploads(logicalPrefix: string): AsyncGenerator<PendingUpload> {
    const storePrefix = this.normalizedPrefix();
    const strip = storePrefix ? `${storePrefix}/` : '';
    let keyMarker: string | undefined;
    let uploadIdMarker: string | undefined;
    const seenMarkers = new Set<string>();
    for (let page = 0; page < MAX_LIST_PAGES; page += 1) {
      const query: Record<string, string> = {
        uploads: '',
        prefix: strip + logicalPrefix,
        'max-uploads': '200'
      };
      if (keyMarker) query['key-marker'] = keyMarker;
      if (uploadIdMarker) query['upload-id-marker'] = uploadIdMarker;
      const response = await this.request('GET', this.bucketUrl(), query, Buffer.alloc(0), {});
      if (!response.ok) throw await this.error('list_multipart_uploads', logicalPrefix, response);
      const text = await response.text();
      for (const match of text.matchAll(/<Upload>([\s\S]*?)<\/Upload>/g)) {
        const key = /<Key>([^<]+)<\/Key>/.exec(match[1]!)?.[1];
        const uploadId = /<UploadId>([^<]+)<\/UploadId>/.exec(match[1]!)?.[1];
        if (key && uploadId) {
          const decodedKey = decodeXmlEntities(key);
          yield {
            key:
              strip && decodedKey.startsWith(strip) ? decodedKey.slice(strip.length) : decodedKey,
            uploadId: decodeXmlEntities(uploadId)
          };
        }
      }
      const truncated = /<IsTruncated>true<\/IsTruncated>/.test(text);
      if (!truncated) return;
      const nextKeyMarker = /<NextKeyMarker>([^<]+)<\/NextKeyMarker>/.exec(text)?.[1];
      const nextUploadIdMarker = /<NextUploadIdMarker>([^<]+)<\/NextUploadIdMarker>/.exec(
        text
      )?.[1];
      if (!nextKeyMarker || !nextUploadIdMarker) {
        throw new Error('S3 multipart-upload list truncated without markers');
      }
      const decodedKeyMarker = decodeXmlEntities(nextKeyMarker);
      const decodedUploadIdMarker = decodeXmlEntities(nextUploadIdMarker);
      const markerKey = `${decodedKeyMarker}\0${decodedUploadIdMarker}`;
      if (seenMarkers.has(markerKey)) {
        throw new Error('S3 multipart-upload list returned repeated pagination markers');
      }
      seenMarkers.add(markerKey);
      keyMarker = decodedKeyMarker;
      uploadIdMarker = decodedUploadIdMarker;
    }
    throw new Error(`S3 multipart-upload list exceeded ${MAX_LIST_PAGES} pages`);
  }

  // --- request plumbing (mirrors S3ObjectStore, plus streaming GETs) ------

  private objectUrl(key: string): string {
    const encoded = encodeKeyPath(key);
    if (this.config.forcePathStyle) {
      return `${this.endpointUrl.origin}/${this.config.bucket}/${encoded}`;
    }
    const host = this.endpointUrl.host;
    return `${this.endpointUrl.protocol}//${this.config.bucket}.${host}/${encoded}`;
  }

  private bucketUrl(): string {
    if (this.config.forcePathStyle) {
      return `${this.endpointUrl.origin}/${this.config.bucket}`;
    }
    return `${this.endpointUrl.protocol}//${this.config.bucket}.${this.endpointUrl.host}`;
  }

  private credentials(): SigV4Credentials {
    return {
      accessKeyId: this.config.accessKeyId,
      secretAccessKey: this.config.secretAccessKey,
      region: this.config.region,
      service: 's3'
    };
  }

  private normalizedPrefix(): string {
    return this.config.prefix.replace(/^\/+|\/+$/g, '');
  }

  private fullKey(key: string): string {
    const prefix = this.normalizedPrefix();
    return prefix ? `${prefix}/${key}` : key;
  }

  /**
   * Signed request whose timeout covers the WHOLE exchange (matching
   * S3ObjectStore). Callers consume the body promptly.
   */
  private async request(
    method: string,
    url: string,
    query: Record<string, string> | undefined,
    payload: Buffer,
    extraHeaders: Record<string, string>
  ): Promise<Response> {
    return this.send(method, url, query, payload, extraHeaders, false);
  }

  /**
   * Signed request for streaming GETs: the timeout covers UP TO the response
   * headers; afterwards the body is caller-paced (a slow artifact consumer
   * must not be killed mid-stream) and cancellation flows through the byte
   * reader's own signal.
   */
  private async requestStream(
    method: string,
    url: string,
    query: Record<string, string> | undefined,
    payload: Buffer,
    extraHeaders: Record<string, string>
  ): Promise<Response> {
    return this.send(method, url, query, payload, extraHeaders, true);
  }

  private async send(
    method: string,
    url: string,
    query: Record<string, string> | undefined,
    payload: Buffer,
    extraHeaders: Record<string, string>,
    headersOnlyTimeout: boolean
  ): Promise<Response> {
    const path = new URL(url).pathname || '/';
    const signed = signRequestV4(
      {
        method,
        path,
        ...(query ? { query } : {}),
        headers: {
          host: new URL(url).host,
          ...extraHeaders
        },
        payload
      },
      this.credentials()
    );
    const init: RequestInit = {
      method,
      headers: { ...extraHeaders, ...signed.headers, authorization: signed.authorization },
      redirect: 'manual'
    };
    if (method !== 'GET' && method !== 'HEAD') init.body = new Uint8Array(payload);
    const target = url + (query ? `?${this.canonicalQueryString(query)}` : '');
    if (!headersOnlyTimeout) {
      init.signal = AbortSignal.timeout(this.config.timeoutMs);
      return fetch(target, init);
    }
    const controller = new AbortController();
    const timer = setTimeout(
      () => controller.abort(new Error('S3 request timed out')),
      this.config.timeoutMs
    );
    try {
      return await fetch(target, { ...init, signal: controller.signal });
    } finally {
      clearTimeout(timer);
    }
  }

  /** Query serialization must match the signer's canonical form. */
  private canonicalQueryString(query: Record<string, string>): string {
    return Object.entries(query)
      .map(([name, value]) => [uriEncode(name), uriEncode(value)] as const)
      .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
      .map(([name, value]) => `${name}=${value}`)
      .join('&');
  }

  private async error(op: string, key: string, response: Response): Promise<Error> {
    if (isRedirectResponse(response)) {
      await response.body?.cancel().catch(() => {});
      return new Error(`S3 ${op} refused redirect (HTTP ${response.status}) for ${key}`);
    }
    const body = await response.text().catch(() => '');
    return new Error(
      `S3 ${op} failed: ${parseS3ErrorCode(body)} (HTTP ${response.status}) for ${key}`
    );
  }
}

function isRedirectResponse(response: Response): boolean {
  return response.type === 'opaqueredirect' || (response.status >= 300 && response.status < 400);
}

// These operations can send HTTP 200 and whitespace before S3 knows the outcome.
async function confirmS3Result(
  response: Response,
  operation: 'CopyObject' | 'CompleteMultipartUpload'
): Promise<void> {
  if (isRedirectResponse(response)) {
    await response.body?.cancel().catch(() => {});
    throw new Error(`S3 ${operation} refused redirect (HTTP ${response.status})`);
  }
  const expectedRoot = `${operation}Result`;
  const text = await response.text();
  if (!response.ok)
    throw new Error(`S3 ${operation} failed: ${parseS3ErrorCode(text)} (HTTP ${response.status})`);
  const root = new DOMParser({
    onError: () => {
      throw new Error('Malformed S3 XML response');
    }
  }).parseFromString(text.trimStart(), 'application/xml').documentElement;
  if (root?.localName === 'Error')
    throw new Error(`S3 ${operation} failed: ${parseS3ErrorCode(text)}`);
  if (
    root?.localName !== expectedRoot ||
    !Array.from(root.childNodes).some(
      (child) =>
        child.nodeType === 1 && child.localName === 'ETag' && (child.textContent ?? '').trim()
    )
  )
    throw new Error(`S3 returned an invalid ${expectedRoot}`);
}

function parseS3ErrorCode(body: string): string {
  const match = /<Code>([^<]+)<\/Code>/.exec(body);
  return match ? (match[1] ?? 'unknown') : 'unknown';
}

function escapeXml(text: string): string {
  return text.replace(/[&<>]/g, (ch) => (ch === '&' ? '&amp;' : ch === '<' ? '&lt;' : '&gt;'));
}

const XML_NAMED_ENTITIES: Record<string, string> = {
  lt: '<',
  gt: '>',
  quot: '"',
  apos: "'",
  amp: '&'
};

function decodeXmlEntities(text: string): string {
  return text.replace(
    /&(lt|gt|quot|apos|amp|#x[0-9a-fA-F]+|#[0-9]+);/g,
    (match, entity: string) => {
      if (entity.startsWith('#')) {
        const code = entity.startsWith('#x')
          ? Number.parseInt(entity.slice(2), 16)
          : Number.parseInt(entity.slice(1), 10);
        const validXmlChar =
          Number.isSafeInteger(code) &&
          ((code >= 0x20 && code <= 0xd7ff) ||
            code === 0x09 ||
            code === 0x0a ||
            code === 0x0d ||
            (code >= 0xe000 && code <= 0x10ffff));
        return validXmlChar ? String.fromCodePoint(code) : match;
      }
      return XML_NAMED_ENTITIES[entity] ?? match;
    }
  );
}
