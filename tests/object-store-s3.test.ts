import { existsSync, readFileSync } from 'node:fs';
import { chmod, mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { randomBytes } from 'node:crypto';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { parse as parseYaml } from 'yaml';
import {
  FsObjectStore,
  InMemoryObjectStore,
  ObjectStoreError,
  S3ObjectStore,
  assertStoreKey,
  encodeKeyPath,
  signRequestV4,
  uriEncode,
  type ObjectStore,
  type S3StoreConfig
} from '@keeco/storage';

/**
 * SigV4 is pinned against the AWS-published worked example (get-vanilla,
 * service iam, from the Signature Version 4 documentation) so the in-repo
 * signer is byte-exact against an independent authoritative vector — no
 * network involved.
 */
describe('SigV4 signer (AWS documentation vector)', () => {
  const credentials = {
    accessKeyId: 'AKIDEXAMPLE',
    secretAccessKey: 'wJalrXUtnFEMI/K7MDENG+bPxRfiCYEXAMPLEKEY',
    region: 'us-east-1',
    service: 'iam'
  };

  it('reproduces the get-vanilla signature exactly', () => {
    const signed = signRequestV4(
      {
        method: 'GET',
        path: '/',
        query: { Action: 'ListUsers', Version: '2010-05-08' },
        headers: {
          host: 'iam.amazonaws.com',
          'content-type': 'application/x-www-form-urlencoded; charset=utf-8'
        },
        payload: Buffer.alloc(0),
        includeContentSha256: false,
        now: new Date('2015-08-30T12:36:00Z')
      },
      credentials
    );

    expect(signed.canonicalRequest).toBe(
      [
        'GET',
        '/',
        'Action=ListUsers&Version=2010-05-08',
        'content-type:application/x-www-form-urlencoded; charset=utf-8',
        'host:iam.amazonaws.com',
        'x-amz-date:20150830T123600Z',
        '',
        'content-type;host;x-amz-date',
        'e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855'
      ].join('\n')
    );
    expect(signed.stringToSign).toBe(
      [
        'AWS4-HMAC-SHA256',
        '20150830T123600Z',
        '20150830/us-east-1/iam/aws4_request',
        'f536975d06c0309214f805bb90ccff089219ecd68b2577efef23edd43b7e1a59'
      ].join('\n')
    );
    expect(signed.signature).toBe(
      '5d672d79c15b13162d9279b0855cfba6789a8edb4c82c400e06b5924a6f2b5d7'
    );
    expect(signed.headers['x-amz-date']).toBe('20150830T123600Z');
  });

  it('includes the payload hash header for S3 by default', () => {
    const signed = signRequestV4(
      {
        method: 'PUT',
        path: '/bucket/traces/a.json.gz',
        headers: { host: 'rustfs.example.com' },
        payload: Buffer.from('payload')
      },
      { ...credentials, service: 's3' }
    );
    expect(signed.headers['x-amz-content-sha256']).toBe(
      '239f59ed55e737c77147cf55ad0c1b030b6d7ee748a7426952f9b852d5a935e5'
    );
    expect(signed.authorization).toContain('SignedHeaders=host;x-amz-content-sha256;x-amz-date');
  });

  it('encodes URI components per RFC 3986', () => {
    expect(uriEncode("a b!*'()~")).toBe('a%20b%21%2A%27%28%29~');
    expect(encodeKeyPath('tenant=local/date=2026-09-21/req 1.json.gz')).toBe(
      'tenant%3Dlocal/date%3D2026-09-21/req%201.json.gz'
    );
  });
});

describe('InMemoryObjectStore', () => {
  it('round-trips and lists by prefix', async () => {
    const store = new InMemoryObjectStore();
    await store.put('tenant=local/date=2026-09-21/a.json.gz', Buffer.from('a'));
    await store.put('tenant=local/date=2026-09-22/b.json.gz', Buffer.from('b'));
    expect((await store.get('tenant=local/date=2026-09-21/a.json.gz'))?.toString()).toBe('a');
    expect(await store.get('nope')).toBeNull();
    expect(await store.list('tenant=local/date=2026-09-21/')).toEqual([
      'tenant=local/date=2026-09-21/a.json.gz'
    ]);
    await store.delete('nope'); // idempotent
    await store.delete('tenant=local/date=2026-09-21/a.json.gz');
    expect(await store.get('tenant=local/date=2026-09-21/a.json.gz')).toBeNull();
  });

  it('rejects keys that escape the key space', () => {
    for (const bad of ['/abs', 'a//b', 'a/./b', 'a/../b', 'a\x00b', '']) {
      expect(() => assertStoreKey(bad)).toThrow(ObjectStoreError);
    }
    expect(() => assertStoreKey('tenant=local/date=2026-09-21/req.json.gz')).not.toThrow();
  });
});

describe('S3ObjectStore prefix, endpoint, and list handling', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  function xmlListResponse(keys: string[]): Response {
    const contents = keys.map((key) => `<Contents><Key>${key}</Key></Contents>`).join('');
    return new Response(
      `<?xml version="1.0" encoding="UTF-8"?><ListBucketResult><IsTruncated>false</IsTruncated>${contents}</ListBucketResult>`,
      { status: 200, headers: { 'content-type': 'application/xml' } }
    );
  }

  const baseConfig: S3StoreConfig = {
    endpoint: 'http://127.0.0.1:9000',
    region: 'us-east-1',
    bucket: 'keeco-test',
    prefix: 'traces/',
    forcePathStyle: true,
    accessKeyId: 'test-access-key',
    secretAccessKey: 'test-secret-key',
    timeoutMs: 5_000
  };

  it('lists all keys under the store prefix when called with an empty prefix', async () => {
    const requestedUrls: string[] = [];
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input) => {
      requestedUrls.push(String(input));
      return xmlListResponse(['traces/tenant=local/b.json.gz', 'traces/tenant=local/a.json.gz']);
    });

    const store = new S3ObjectStore(baseConfig);
    const keys = await store.list('');

    expect(keys).toEqual(['tenant=local/a.json.gz', 'tenant=local/b.json.gz']);
    expect(requestedUrls).toEqual([
      'http://127.0.0.1:9000/keeco-test?list-type=2&prefix=traces%2F'
    ]);
  });

  it('handles empty or root store prefix and trailing-slash endpoint without mangling URLs or keys', async () => {
    const requestedUrls: string[] = [];
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
      const url = String(input);
      requestedUrls.push(`${init?.method ?? 'GET'} ${url}`);
      if (init?.method === 'PUT') return new Response(null, { status: 200 });
      return xmlListResponse(['tenant=local/a.json.gz']);
    });

    const store = new S3ObjectStore({
      ...baseConfig,
      endpoint: 'http://127.0.0.1:9000/',
      prefix: ''
    });

    await store.put('tenant=local/a.json.gz', Buffer.from('payload'));
    const allKeys = await store.list('');
    const scopedKeys = await store.list('tenant=local/');

    expect(allKeys).toEqual(['tenant=local/a.json.gz']);
    expect(scopedKeys).toEqual(['tenant=local/a.json.gz']);
    expect(requestedUrls).toEqual([
      'PUT http://127.0.0.1:9000/keeco-test/tenant%3Dlocal/a.json.gz',
      'GET http://127.0.0.1:9000/keeco-test?list-type=2&prefix=',
      'GET http://127.0.0.1:9000/keeco-test?list-type=2&prefix=tenant%3Dlocal%2F'
    ]);
  });

  it('normalizes leading slashes in config prefix and still rejects invalid list prefixes', async () => {
    const requestedUrls: string[] = [];
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input) => {
      requestedUrls.push(String(input));
      return new Response(null, { status: 200 });
    });

    const store = new S3ObjectStore({
      ...baseConfig,
      prefix: '/document-content/'
    });

    await store.put('doc/item.bin', Buffer.from('bytes'));
    expect(requestedUrls).toEqual([
      'http://127.0.0.1:9000/keeco-test/document-content/doc/item.bin'
    ]);
    await expect(store.list('a/../b')).rejects.toThrow(ObjectStoreError);
    await expect(store.list('/abs')).rejects.toThrow(ObjectStoreError);
  });

  it('decodes &apos;, numeric XML entities, and continuation tokens without double-decoding', async () => {
    const requestedUrls: string[] = [];
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input) => {
      const url = String(input);
      requestedUrls.push(url);
      if (requestedUrls.length === 1) {
        return new Response(
          '<?xml version="1.0" encoding="UTF-8"?><ListBucketResult>' +
            '<IsTruncated>true</IsTruncated>' +
            '<NextContinuationToken>tok&apos;&#x2b;1</NextContinuationToken>' +
            '<Contents><Key>traces/a&apos;s &#x27;file&#x27; &amp;apos;.bin</Key></Contents>' +
            '</ListBucketResult>',
          { status: 200, headers: { 'content-type': 'application/xml' } }
        );
      }
      return xmlListResponse(['traces/b&#39;s.bin']);
    });

    const store = new S3ObjectStore(baseConfig);
    const keys = await store.list('');

    expect(keys).toEqual(["a's 'file' &apos;.bin", "b's.bin"]);
    expect(requestedUrls[1]).toContain('continuation-token=tok%27%2B1');
  });

  it('refuses HTTP redirects fail-closed and passes redirect: manual on S3 requests', async () => {
    const seenRedirects: Array<RequestRedirect | undefined> = [];
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (_input, init) => {
      seenRedirects.push(init?.redirect);
      return new Response(null, {
        status: 302,
        headers: { location: 'https://evil.example/redirected' }
      });
    });

    const store = new S3ObjectStore(baseConfig);
    await expect(store.get('tenant=local/a.bin')).rejects.toMatchObject({
      code: 'redirect_refused',
      statusCode: 302
    });
    expect(seenRedirects).toEqual(['manual']);
  });

  it('validates endpoint scheme/credentials/query, bucket name, and timeoutMs in constructor', () => {
    for (const badEndpoint of [
      'ftp://127.0.0.1:9000',
      'http://user:pass@127.0.0.1:9000',
      'http://127.0.0.1:9000?x=1',
      'http://127.0.0.1:9000#frag',
      'http://127.0.0.1:9000/extra'
    ]) {
      expect(() => new S3ObjectStore({ ...baseConfig, endpoint: badEndpoint })).toThrow(
        ObjectStoreError
      );
    }
    for (const badBucket of [
      '',
      'ab',
      'evil.com@',
      'bad/bucket',
      'a..b',
      'UPPER',
      '-bad',
      'bad-'
    ]) {
      expect(() => new S3ObjectStore({ ...baseConfig, bucket: badBucket })).toThrow(
        ObjectStoreError
      );
    }
    for (const badTimeout of [0, -1, Number.NaN, Number.POSITIVE_INFINITY, 1.5]) {
      expect(() => new S3ObjectStore({ ...baseConfig, timeoutMs: badTimeout })).toThrow(
        ObjectStoreError
      );
    }
  });

  it('aborts list pagination immediately when NextContinuationToken repeats', async () => {
    let calls = 0;
    vi.spyOn(globalThis, 'fetch').mockImplementation(async () => {
      calls += 1;
      return new Response(
        '<?xml version="1.0" encoding="UTF-8"?><ListBucketResult>' +
          '<IsTruncated>true</IsTruncated>' +
          '<NextContinuationToken>stuck-token</NextContinuationToken>' +
          '<Contents><Key>traces/a.bin</Key></Contents>' +
          '</ListBucketResult>',
        { status: 200, headers: { 'content-type': 'application/xml' } }
      );
    });

    const store = new S3ObjectStore(baseConfig);
    await expect(store.list('')).rejects.toMatchObject({ code: 'list_truncated' });
    expect(calls).toBe(2);
  });
});

describe('FsObjectStore', () => {
  it('lists legitimate .tmp keys while hiding atomic staging files and rejecting invalid prefixes', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'keeco-fs-object-store-'));
    try {
      const store = new FsObjectStore(dir);
      await store.put('exports/report.tmp', Buffer.from('draft'));
      await store.put('exports/normal.bin', Buffer.from('ok'));
      await writeFile(join(dir, 'exports', `normal.bin.${'a'.repeat(32)}.tmp`), Buffer.from('wip'));

      expect(await store.list('exports/')).toEqual(['exports/normal.bin', 'exports/report.tmp']);
      await expect(store.list('a/../b')).rejects.toThrow(ObjectStoreError);
      await expect(store.list('/abs')).rejects.toThrow(ObjectStoreError);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it('prunes unrelated directories during prefix listing and handles partial, missing, and non-directory prefixes', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'keeco-fs-object-store-prune-'));
    const unrelatedDir = join(dir, 'tenant=other', 'restricted');
    try {
      const store = new FsObjectStore(dir);
      await store.put('tenant=target/date=2026-12-11/a.bin', Buffer.from('a'));
      await store.put('tenant=target/date=2026-12-11/nested/b.bin', Buffer.from('b'));
      await store.put('tenant=target/doc-file.bin', Buffer.from('doc'));
      await store.put('tenant=target/docs/sub.bin', Buffer.from('sub'));
      await store.put('tenant=target/other/skip.bin', Buffer.from('skip'));

      if (process.platform !== 'win32' && process.getuid?.() !== 0) {
        await mkdir(unrelatedDir, { recursive: true });
        await chmod(unrelatedDir, 0o000);
      }

      expect(await store.list('tenant=target/date=2026-12-11/')).toEqual([
        'tenant=target/date=2026-12-11/a.bin',
        'tenant=target/date=2026-12-11/nested/b.bin'
      ]);
      expect(await store.list('tenant=target/doc')).toEqual([
        'tenant=target/doc-file.bin',
        'tenant=target/docs/sub.bin'
      ]);
      expect(await store.list('tenant=target/date=2026-12-11/a.bin/child')).toEqual([]);
      expect(await store.list('tenant=missing/date=2026-12-11/')).toEqual([]);
    } finally {
      await chmod(unrelatedDir, 0o700).catch(() => {});
      await rm(dir, { recursive: true, force: true });
    }
  });

  it('treats directory-prefix and non-directory-ancestor keys as absent on get/delete and rejects trailing-slash object keys', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'keeco-fs-object-store-parity-'));
    try {
      const store = new FsObjectStore(dir);
      await store.put('tenant=a/doc.bin', Buffer.from('hello'));

      expect(await store.get('tenant=a')).toBeNull();
      expect(await store.get('tenant=a/doc.bin/child')).toBeNull();
      await expect(store.delete('tenant=a')).resolves.toBeUndefined();
      await expect(store.delete('tenant=a/doc.bin/child')).resolves.toBeUndefined();
      expect((await store.get('tenant=a/doc.bin'))?.toString('utf8')).toBe('hello');

      await expect(store.put('tenant=a/', Buffer.from('x'))).rejects.toMatchObject({
        code: 'invalid_key'
      });
      await expect(store.get('tenant=a/')).rejects.toMatchObject({ code: 'invalid_key' });
      await expect(store.delete('tenant=a/')).rejects.toMatchObject({ code: 'invalid_key' });
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});

/**
 * Live round-trip against a real S3-compatible endpoint (RustFS via
 * deploy/compose.yaml, or Alibaba Cloud OSS). EXECUTED ONLY when
 * .local/object-store.yaml exists (root/operator provides it, gitignored);
 * skipped everywhere else. Keys are unique per run and deleted afterwards.
 */
const STORE_CONFIG = resolve('.local/object-store.yaml');
const describeStore = existsSync(STORE_CONFIG) ? describe : describe.skip;

describeStore('S3ObjectStore live round-trip', () => {
  let config: S3StoreConfig;
  let store: ObjectStore | null = null;
  let runPrefix: string;

  beforeAll(async () => {
    config = parseYaml(readFileSync(STORE_CONFIG, 'utf8'))['archive'] as S3StoreConfig;
    const candidate = new S3ObjectStore(config);
    try {
      await candidate.ensureBucket();
      await candidate.put('.connectivity-probe', Buffer.from('ok'));
      await candidate.delete('.connectivity-probe');
      store = candidate;
    } catch {
      store = null; // endpoint not reachable in this environment: skip
    }
  }, 30_000);

  it('put/get/list/delete round-trip with prefix isolation', async (ctx) => {
    if (!store) ctx.skip();
    runPrefix = `roundtrip-${randomBytes(4).toString('hex')}`;
    const keyA = `${runPrefix}/tenant=local/date=2026-09-21/a.json.gz`;
    const keyB = `${runPrefix}/tenant=local/date=2026-09-22/b.json.gz`;
    const outside = `outside-${runPrefix}/x.json.gz`;
    try {
      await store!.put(keyA, Buffer.from('trace-a'), 'application/gzip');
      await store!.put(keyB, Buffer.from('trace-b'), 'application/gzip');
      await store!.put(outside, Buffer.from('x'));

      expect((await store!.get(keyA))?.toString()).toBe('trace-a');
      expect(await store!.get(`${runPrefix}/missing`)).toBeNull();
      expect(await store!.list(`${runPrefix}/`)).toEqual([keyA, keyB]);
      expect(await store!.list(`${runPrefix}/tenant=local/date=2026-09-21/`)).toEqual([keyA]);

      await store!.delete(keyA);
      expect(await store!.get(keyA)).toBeNull();
      await store!.delete(keyA); // idempotent
      expect(await store!.list(`${runPrefix}/`)).toEqual([keyB]);
    } finally {
      await store!.delete(keyB).catch(() => {});
      await store!.delete(outside).catch(() => {});
    }
  }, 60_000);
});
