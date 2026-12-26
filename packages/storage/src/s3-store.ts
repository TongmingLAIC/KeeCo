import { createHmac, createHash } from 'node:crypto';
import { ObjectStoreError, type ObjectStore, assertStoreKey } from './object-store.js';

/**
 * S3-compatible object store over plain fetch + an in-repo Signature Version
 * 4 implementation — no AWS SDK dependency (KeeCo adds no SDKs; both target
 * providers speak plain S3):
 *
 *  - RustFS (self-hosted, path-style): endpoint http://127.0.0.1:9000,
 *    region us-east-1, forcePathStyle: true;
 *  - Alibaba Cloud OSS (S3-compatible data plane): endpoint
 *    https://oss-<region>.aliyuncs.com (or …-internal…), region cn-<city>,
 *    forcePathStyle: false (virtual-hosted).
 *
 * Auth is header-based AWS4-HMAC-SHA256 with a real SHA-256 payload hash;
 * ListObjectsV2 paginates internally. Node's global fetch ignores
 * HTTP(S)_PROXY env vars, so daemon-level proxy configuration on shared
 * hosts cannot reroute these calls. Credentials are infrastructure
 * configuration and belong in gitignored local YAML only (same posture as
 * knowledge.ragflow.apiKey); they are never logged.
 */

const MAX_LIST_PAGES = 100;

export interface S3StoreConfig {
  /** http(s) origin of the S3 API, no trailing slash (port allowed). */
  readonly endpoint: string;
  readonly region: string;
  readonly bucket: string;
  /** Logical key prefix; stored keys are `${prefix}/${key}`. */
  readonly prefix: string;
  /** RustFS/MinIO: true. OSS: false (virtual-hosted bucket in hostname). */
  readonly forcePathStyle: boolean;
  readonly accessKeyId: string;
  readonly secretAccessKey: string;
  readonly timeoutMs: number;
}

export interface SigV4Credentials {
  readonly accessKeyId: string;
  readonly secretAccessKey: string;
  readonly region: string;
  readonly service: string;
}

export interface SigV4Request {
  readonly method: string;
  /** URI-encoded path beginning with '/' (keys are encoded per segment). */
  readonly path: string;
  readonly query?: Record<string, string>;
  readonly headers?: Record<string, string>;
  readonly payload?: Buffer;
  /** When true the x-amz-content-sha256 header is signed too (S3 requires
   *  it; other services such as iam must omit it). Default true. */
  readonly includeContentSha256?: boolean;
  /** Fixed clock for deterministic tests (AWS published vectors). */
  readonly now?: Date;
}

function hmac(key: Buffer | string, data: string): Buffer {
  return createHmac('sha256', key).update(data, 'utf8').digest();
}

function sha256Hex(data: Buffer): string {
  return createHash('sha256').update(data).digest('hex');
}

/** RFC 3986 encode: keep unreserved A-Z a-z 0-9 - _ . ~ only. */
export function uriEncode(value: string): string {
  return encodeURIComponent(value).replace(
    /[!'()*]/g,
    (char) => `%${char.charCodeAt(0).toString(16).toUpperCase()}`
  );
}

/** URI-encode an S3 key per path segment, preserving '/' separators. */
export function encodeKeyPath(key: string): string {
  return key
    .split('/')
    .map((segment) => uriEncode(segment))
    .join('/');
}

function trimHeaderValue(value: string): string {
  return value.trim().replace(/\s+/g, ' ');
}

function isoBasic(date: Date): string {
  return date
    .toISOString()
    .replace(/[-:]/g, '')
    .replace(/\.\d{3}Z$/, 'Z');
}

function scopeDate(date: Date): string {
  return isoBasic(date).slice(0, 8);
}

export function signingKey(credentials: SigV4Credentials, date: Date): Buffer {
  const kDate = hmac(`AWS4${credentials.secretAccessKey}`, scopeDate(date));
  const kRegion = hmac(kDate, credentials.region);
  const kService = hmac(kRegion, credentials.service);
  return hmac(kService, 'aws4_request');
}

export interface SigV4Signature {
  readonly authorization: string;
  /** Ready-to-send lowercase headers (host, x-amz-date, x-amz-content-sha256
   *  when included, plus any provided extras). */
  readonly headers: Record<string, string>;
  readonly canonicalRequest: string;
  readonly stringToSign: string;
  readonly signature: string;
}

/**
 * Pure SigV4 header signer. Verified against the AWS-published worked
 * example (get-vanilla, service iam) in tests/object-store-s3.test.ts.
 */
export function signRequestV4(
  request: SigV4Request,
  credentials: SigV4Credentials
): SigV4Signature {
  const now = request.now ?? new Date();
  const amzDate = isoBasic(now);
  const payloadHash = sha256Hex(request.payload ?? Buffer.alloc(0));

  const headerMap = new Map<string, string>();
  for (const [name, value] of Object.entries(request.headers ?? {})) {
    headerMap.set(name.toLowerCase(), trimHeaderValue(value));
  }
  headerMap.set('x-amz-date', amzDate);
  const includeContentSha256 = request.includeContentSha256 ?? true;
  if (includeContentSha256) headerMap.set('x-amz-content-sha256', payloadHash);

  const signedHeaderNames = [...headerMap.keys()].sort();
  // Each header line terminates with '\n'; the structural join('\n') below
  // then yields exactly the single blank line the canonical form requires.
  const canonicalHeaders = signedHeaderNames
    .map((name) => `${name}:${headerMap.get(name)!}\n`)
    .join('');
  const signedHeaders = signedHeaderNames.join(';');

  const canonicalQuery = Object.entries(request.query ?? {})
    .map(([name, value]) => [uriEncode(name), uriEncode(value)] as const)
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
    .map(([name, value]) => `${name}=${value}`)
    .join('&');

  const canonicalRequest = [
    request.method.toUpperCase(),
    request.path,
    canonicalQuery,
    canonicalHeaders,
    signedHeaders,
    payloadHash
  ].join('\n');

  const credentialScope = `${scopeDate(now)}/${credentials.region}/${credentials.service}/aws4_request`;
  const stringToSign = [
    'AWS4-HMAC-SHA256',
    amzDate,
    credentialScope,
    sha256Hex(Buffer.from(canonicalRequest, 'utf8'))
  ].join('\n');

  const signature = createHmac('sha256', signingKey(credentials, now))
    .update(stringToSign, 'utf8')
    .digest('hex');

  return {
    authorization:
      `AWS4-HMAC-SHA256 Credential=${credentials.accessKeyId}/${credentialScope}, ` +
      `SignedHeaders=${signedHeaders}, Signature=${signature}`,
    headers: Object.fromEntries(
      [...headerMap.entries()].map(([name, value]) => [name, value] as const)
    ),
    canonicalRequest,
    stringToSign,
    signature
  };
}

function parseS3ErrorCode(body: string): string {
  const match = /<Code>([^<]+)<\/Code>/.exec(body);
  return match ? (match[1] ?? 'unknown') : 'unknown';
}

export class S3ObjectStore implements ObjectStore {
  private readonly endpointUrl: URL;

  constructor(private readonly config: S3StoreConfig) {
    let endpointUrl: URL;
    try {
      endpointUrl = new URL(config.endpoint);
    } catch {
      throw new ObjectStoreError('S3 endpoint is invalid', 'invalid_endpoint');
    }
    if (
      !['http:', 'https:'].includes(endpointUrl.protocol) ||
      endpointUrl.username ||
      endpointUrl.password ||
      endpointUrl.search ||
      endpointUrl.hash ||
      (endpointUrl.pathname !== '/' && endpointUrl.pathname !== '')
    ) {
      throw new ObjectStoreError(
        'S3 endpoint must be an http(s) origin without credentials, path, query, or fragment',
        'invalid_endpoint'
      );
    }
    if (!/^[a-z0-9][a-z0-9.-]{1,61}[a-z0-9]$/.test(config.bucket) || config.bucket.includes('..')) {
      throw new ObjectStoreError('S3 bucket name is invalid', 'invalid_bucket');
    }
    if (!Number.isSafeInteger(config.timeoutMs) || config.timeoutMs <= 0) {
      throw new ObjectStoreError('S3 timeoutMs must be a positive integer', 'invalid_config');
    }
    this.endpointUrl = endpointUrl;
  }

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

  private async request(
    method: string,
    url: string,
    query: Record<string, string> | undefined,
    payload: Buffer,
    extraHeaders: Record<string, string>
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
      redirect: 'manual',
      signal: AbortSignal.timeout(this.config.timeoutMs)
    };
    if (method !== 'GET' && method !== 'HEAD') init.body = new Uint8Array(payload);
    return fetch(url + (query ? `?${this.canonicalQueryString(query)}` : ''), init);
  }

  /** Query serialization must match the signer's canonical form. */
  private canonicalQueryString(query: Record<string, string>): string {
    return Object.entries(query)
      .map(([name, value]) => [uriEncode(name), uriEncode(value)] as const)
      .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
      .map(([name, value]) => `${name}=${value}`)
      .join('&');
  }

  private normalizedPrefix(): string {
    return this.config.prefix.replace(/^\/+|\/+$/g, '');
  }

  private fullKey(key: string): string {
    assertStoreKey(key);
    const prefix = this.normalizedPrefix();
    return prefix ? `${prefix}/${key}` : key;
  }

  async ensureBucket(): Promise<void> {
    const response = await this.request('PUT', this.bucketUrl(), undefined, Buffer.alloc(0), {});
    if (response.ok || response.status === 409) {
      await response.arrayBuffer().catch(() => {});
      return;
    }
    throw await this.error('ensure_bucket', '', response);
  }

  async put(key: string, body: Buffer, contentType?: string): Promise<void> {
    const response = await this.request('PUT', this.objectUrl(this.fullKey(key)), undefined, body, {
      ...(contentType ? { 'content-type': contentType } : {})
    });
    if (response.ok) {
      await response.arrayBuffer().catch(() => {});
      return;
    }
    throw await this.error('put', key, response);
  }

  async get(key: string): Promise<Buffer | null> {
    const response = await this.request(
      'GET',
      this.objectUrl(this.fullKey(key)),
      undefined,
      Buffer.alloc(0),
      {}
    );
    if (response.status === 404) {
      await response.arrayBuffer().catch(() => {});
      return null;
    }
    if (response.ok) return Buffer.from(await response.arrayBuffer());
    throw await this.error('get', key, response);
  }

  async delete(key: string): Promise<void> {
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

  async list(prefix: string): Promise<string[]> {
    if (prefix !== '') assertStoreKey(prefix);
    const storePrefix = this.normalizedPrefix();
    const strip = storePrefix ? `${storePrefix}/` : '';
    const logicalPrefix = `${strip}${prefix}`;
    const keys: string[] = [];
    let continuationToken: string | undefined;
    const seenTokens = new Set<string>();
    for (let page = 0; page < MAX_LIST_PAGES; page += 1) {
      const query: Record<string, string> = { 'list-type': '2', prefix: logicalPrefix };
      if (continuationToken) query['continuation-token'] = continuationToken;
      const response = await this.request('GET', this.bucketUrl(), query, Buffer.alloc(0), {});
      if (!response.ok) throw await this.error('list', prefix, response);
      const text = await response.text();
      for (const match of text.matchAll(/<Key>([^<]+)<\/Key>/g)) {
        keys.push(decodeXmlEntities(match[1]!));
      }
      const truncated = /<IsTruncated>true<\/IsTruncated>/.test(text);
      const token = /<NextContinuationToken>([^<]+)<\/NextContinuationToken>/.exec(text)?.[1];
      if (!truncated) {
        return keys
          .map((key) => (strip && key.startsWith(strip) ? key.slice(strip.length) : key))
          .sort();
      }
      if (!token)
        throw new ObjectStoreError('List truncated without a continuation token', 'list_truncated');
      const nextToken = decodeXmlEntities(token);
      if (seenTokens.has(nextToken)) {
        throw new ObjectStoreError('List returned a repeated continuation token', 'list_truncated');
      }
      seenTokens.add(nextToken);
      continuationToken = nextToken;
    }
    throw new ObjectStoreError(`List exceeded ${MAX_LIST_PAGES} pages`, 'list_too_large');
  }

  private async error(op: string, key: string, response: Response): Promise<ObjectStoreError> {
    if (response.status >= 300 && response.status < 400) {
      await response.body?.cancel().catch(() => {});
      return new ObjectStoreError(
        `S3 ${op} failed: unexpected redirect (HTTP ${response.status})`,
        'redirect_refused',
        response.status,
        key
      );
    }
    const body = await response.text().catch(() => '');
    const code = parseS3ErrorCode(body);
    return new ObjectStoreError(
      `S3 ${op} failed: ${code} (HTTP ${response.status})`,
      code,
      response.status,
      key
    );
  }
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
        return Number.isSafeInteger(code) && code >= 0 && code <= 0x10ffff
          ? String.fromCodePoint(code)
          : match;
      }
      return XML_NAMED_ENTITIES[entity] ?? match;
    }
  );
}
