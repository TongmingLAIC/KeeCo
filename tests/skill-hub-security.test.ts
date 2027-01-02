import { deflateRawSync } from 'node:zlib';
import { describe, expect, it, vi } from 'vitest';
import {
  DefaultHubRedirectGuard,
  HUB_COMMUNITY_MAX_ENTRIES,
  SkillHubClient,
  hubArchiveDigest,
  inspectHubPackage,
  sanitizeHubUrl,
  type HubFilesystemView
} from '@keeco/skills';
import { crc32 } from '@keeco/zip';

const source = { key: 'community', origin: 'https://hub.example' };
const credentials = {
  async resolveApiKey() {
    return 'source-secret';
  }
};
const publicAddress = { address: '93.184.216.34', family: 4 };

// No sockets or external DNS: the same checked-address contract is exercised
// at the injected transport boundary that production HTTPS lookup consumes.
describe('Skill Hub download trust boundaries', () => {
  it.each([
    '[::ffff:127.0.0.1]',
    '[::ffff:7f00:1]',
    '[::127.0.0.1]',
    '[64:ff9b::7f00:1]',
    '[2002:7f00:1::]',
    '100.100.100.200',
    '198.18.0.1',
    '168.63.129.16',
    '192.0.2.1',
    '240.0.0.1',
    'localhost.',
    'app.localhost.',
    'metadata.google.internal.'
  ])('refuses reserved or embedded private target %s', async (host) => {
    await expect(
      new DefaultHubRedirectGuard().assertAllowedHop(new URL(`https://${host}/`))
    ).rejects.toMatchObject({ code: 'hub_redirect_refused' });
  });

  it('passes the exact checked address to the transport once per hop and strips cross-origin credentials', async () => {
    const resolveHost = vi.fn(async () => [publicAddress]);
    const fetch = vi.fn(
      async (url: string, init: RequestInit, addresses: readonly { address: string }[]) => {
        expect(addresses).toEqual([publicAddress]);
        if (url.startsWith(source.origin))
          return new Response(null, {
            status: 302,
            headers: { location: 'https://cdn.example/file?signature=SECRET#fragment' }
          });
        expect(new Headers(init.headers).has('x-api-key')).toBe(false);
        return new Response('package');
      }
    );
    const client = new SkillHubClient({ sources: [source], credentials, fetch, resolveHost });
    const result = await client.packageArchive(source.key, 'asset', '1');
    expect(resolveHost.mock.calls).toEqual([['hub.example'], ['cdn.example']]);
    expect(fetch).toHaveBeenCalledTimes(2);
    expect(result.finalUrl).toBe('https://cdn.example/file');
  });

  it('an injected transport or custom hop guard cannot bypass private DNS validation', async () => {
    const fetch = vi.fn(async () => new Response('should not run'));
    const client = new SkillHubClient({
      sources: [source],
      credentials,
      fetch,
      resolveHost: async () => [{ address: '127.0.0.1', family: 4 }],
      redirectGuard: { async assertAllowedHop() {} }
    });
    await expect(client.packageArchive(source.key, 'asset', '1')).rejects.toMatchObject({
      code: 'hub_redirect_refused'
    });
    expect(fetch).not.toHaveBeenCalled();
  });

  it('never accepts ETag in place of the declared digest', () => {
    const client = new SkillHubClient({ sources: [source], credentials });
    const bytes = new TextEncoder().encode('package');
    const digest = hubArchiveDigest(bytes);
    const download = {
      bytes,
      digest,
      etag: `"${digest}"`,
      version: '1',
      sourceKind: 'archive' as const,
      finalUrl: source.origin,
      integrity: 'snapshot' as const,
      redirectHops: 0
    };
    const filesystem = {
      version: '1',
      download: { digest: `sha256:${'f'.repeat(64)}`, bytes: bytes.length }
    } as HubFilesystemView;
    expect(() => client.verifyDeclared(download, filesystem)).toThrow('不一致');
    client.verifyDeclared(download, {
      ...filesystem,
      download: { ...filesystem.download, digest: null }
    });
    expect(download.integrity).toBe('snapshot');
  });

  it('redacts signed URL query, credentials and fragment, including errors', async () => {
    expect(
      sanitizeHubUrl('https://user:password@cdn.example/package?X-Amz-Signature=SECRET#token')
    ).toBe('https://cdn.example/package');
    const client = new SkillHubClient({
      sources: [source],
      credentials,
      resolveHost: async () => [publicAddress],
      fetch: async () => {
        throw new Error('https://cdn.example/?token=SECRET');
      }
    });
    try {
      await client.packageArchive(source.key, 'asset', 'signed-secret');
      throw new Error('expected failure');
    } catch (error) {
      expect(String(error)).not.toContain('SECRET');
      expect(String(error)).not.toContain('signed-secret');
      expect((error as Error).cause).toBeUndefined();
    }
  });
});

const TEXT_ENCODER = new TextEncoder();

function buildDeflateArchive(entries: Record<string, Uint8Array>): Uint8Array {
  const locals: Uint8Array[] = [];
  const centrals: Uint8Array[] = [];
  let offset = 0;
  for (const [name, raw] of Object.entries(entries)) {
    const nameBytes = TEXT_ENCODER.encode(name);
    const checksum = crc32(raw);
    const deflated = new Uint8Array(deflateRawSync(raw));
    const local = new Uint8Array(30 + nameBytes.length + deflated.length);
    const lv = new DataView(local.buffer);
    lv.setUint32(0, 0x04034b50, true);
    lv.setUint16(4, 20, true);
    lv.setUint16(6, 0x0800, true);
    lv.setUint16(8, 8, true);
    lv.setUint32(14, checksum, true);
    lv.setUint32(18, deflated.length, true);
    lv.setUint32(22, raw.length, true);
    lv.setUint16(26, nameBytes.length, true);
    local.set(nameBytes, 30);
    local.set(deflated, 30 + nameBytes.length);
    locals.push(local);

    const central = new Uint8Array(46 + nameBytes.length);
    const cv = new DataView(central.buffer);
    cv.setUint32(0, 0x02014b50, true);
    cv.setUint16(4, 20, true);
    cv.setUint16(6, 20, true);
    cv.setUint16(8, 0x0800, true);
    cv.setUint16(10, 8, true);
    cv.setUint32(16, checksum, true);
    cv.setUint32(20, deflated.length, true);
    cv.setUint32(24, raw.length, true);
    cv.setUint16(28, nameBytes.length, true);
    cv.setUint32(42, offset, true);
    central.set(nameBytes, 46);
    centrals.push(central);
    offset += local.length;
  }
  const centralSize = centrals.reduce((sum, part) => sum + part.length, 0);
  const eocd = new Uint8Array(22);
  const ev = new DataView(eocd.buffer);
  ev.setUint32(0, 0x06054b50, true);
  ev.setUint16(8, centrals.length, true);
  ev.setUint16(10, centrals.length, true);
  ev.setUint32(12, centralSize, true);
  ev.setUint32(16, offset, true);
  const out = new Uint8Array(offset + centralSize + eocd.length);
  let pos = 0;
  for (const part of [...locals, ...centrals, eocd]) {
    out.set(part, pos);
    pos += part.length;
  }
  return out;
}

function makeSemiCompressibleBytes(totalBytes: number, randomPrefixBytes: number): Uint8Array {
  const buf = new Uint8Array(totalBytes);
  let state = 0x12345678;
  for (let i = 0; i < randomPrefixBytes; i += 1) {
    state ^= state << 13;
    state ^= state >>> 17;
    state ^= state << 5;
    buf[i] = state & 0xff;
  }
  return buf;
}

const SAMPLE_SKILL_MD = TEXT_ENCODER.encode(
  '---\nname: sample-skill\ndescription: A valid sample skill.\n---\n\n# Sample\n'
);

function filesystemView(entryPath: string): HubFilesystemView {
  return {
    sourceKey: 'community',
    remoteAssetId: '0195f1e0-0000-7000-8000-000000000001',
    version: '1.0.0',
    entryPath,
    files: [],
    download: { kind: 'archive', url: 'https://hub.example/pkg.zip', digest: null, bytes: null },
    fetchedAt: '2026-01-01T00:00:00.000Z',
    stale: false
  };
}

describe('Skill Hub package inspection bounds and entry path boundaries', () => {
  it('short-circuits before decompressing entries when community file or package size caps are exceeded', () => {
    const tenMiB = makeSemiCompressibleBytes(10 * 1024 * 1024, 350 * 1024);
    const archive = buildDeflateArchive({
      'pkg/SKILL.md': SAMPLE_SKILL_MD,
      'pkg/references/a.txt': tenMiB,
      'pkg/references/b.txt': tenMiB
    });
    const result = inspectHubPackage(archive, filesystemView('pkg'));
    expect(result.installable).toBe(false);
    expect(result.entryPath).toBe('pkg/SKILL.md');
    expect(result.findings.some((finding) => finding.code === 'file_too_large')).toBe(true);
    expect(result.findings.some((finding) => finding.code === 'package_too_large')).toBe(true);
    expect(result.files).toHaveLength(0);
    expect(result.entry.bytes.length).toBe(0);
  });

  it('short-circuits before decompressing entries when community entry count cap is exceeded', () => {
    const entries: Record<string, Uint8Array> = { 'pkg/SKILL.md': SAMPLE_SKILL_MD };
    const tiny = TEXT_ENCODER.encode('x');
    for (let i = 0; i < HUB_COMMUNITY_MAX_ENTRIES; i += 1) {
      entries[`pkg/references/f-${i}.txt`] = tiny;
    }
    const archive = buildDeflateArchive(entries);
    const result = inspectHubPackage(archive, filesystemView('pkg'));
    expect(result.installable).toBe(false);
    expect(result.findings.some((finding) => finding.code === 'too_many_entries')).toBe(true);
    expect(result.files).toHaveLength(0);
    expect(result.entry.bytes.length).toBe(0);
  });

  it('refuses non-segment SKILL.md suffixes that would spoof the entry and include sibling directories', () => {
    const spoofedArchive = buildDeflateArchive({
      'pkg/NOTSKILL.md': SAMPLE_SKILL_MD,
      'pkg/NOTscripts/payload.sh': TEXT_ENCODER.encode('#!/bin/sh\necho spoofed\n')
    });
    expect(() => inspectHubPackage(spoofedArchive, filesystemView('pkg/NOTSKILL.md'))).toThrowError(
      /SKILL\.md/
    );

    const rootSpoofedArchive = buildDeflateArchive({
      'NOTSKILL.md': SAMPLE_SKILL_MD
    });
    expect(() => inspectHubPackage(rootSpoofedArchive, filesystemView('NOTSKILL.md'))).toThrowError(
      /SKILL\.md/
    );
  });
});

describe('Skill Hub HTTP status classification and redirect handling', () => {
  it.each([
    [401, 'hub_unauthorized'],
    [403, 'hub_forbidden'],
    [404, 'hub_version_not_found'],
    [413, 'hub_package_too_large'],
    [429, 'hub_rate_limited']
  ] as const)(
    'classifies packageArchive HTTP %i responses as %s and cancels the unread body',
    async (status, expectedCode) => {
      let bodyCanceled = false;
      const client = new SkillHubClient({
        sources: [source],
        credentials,
        resolveHost: async () => [publicAddress],
        fetch: async () =>
          new Response(
            new ReadableStream({
              cancel() {
                bodyCanceled = true;
              }
            }),
            { status }
          )
      });
      await expect(client.packageArchive(source.key, 'asset', '1.0.0')).rejects.toMatchObject({
        code: expectedCode,
        status
      });
      expect(bodyCanceled).toBe(true);
    }
  );

  it('maps malformed redirect Location headers to hub_protocol_error in packageArchive', async () => {
    let bodyCanceled = false;
    const client = new SkillHubClient({
      sources: [source],
      credentials,
      resolveHost: async () => [publicAddress],
      fetch: async () =>
        new Response(
          new ReadableStream({
            cancel() {
              bodyCanceled = true;
            }
          }),
          { status: 302, headers: { location: 'http://[invalid' } }
        )
    });
    await expect(client.packageArchive(source.key, 'asset', '1.0.0')).rejects.toMatchObject({
      code: 'hub_protocol_error'
    });
    expect(bodyCanceled).toBe(true);
  });

  it('resolves relative redirect hops against the current URL in requestJson and preserves stale fallback on malformed Location', async () => {
    const requestedUrls: string[] = [];
    let detailCalls = 0;
    const client = new SkillHubClient({
      sources: [source],
      credentials,
      resolveHost: async () => [publicAddress],
      limits: { readRetries: 0 },
      fetch: async (url) => {
        requestedUrls.push(url);
        if (url === 'https://hub.example/api/capabilities/detail?id=rel') {
          return new Response(null, { status: 302, headers: { location: 'resolved-detail' } });
        }
        if (url === 'https://hub.example/api/capabilities/resolved-detail') {
          return new Response(JSON.stringify({ code: '0000', bo: { name: 'Resolved Skill' } }), {
            status: 200,
            headers: { 'content-type': 'application/json' }
          });
        }
        if (url === 'https://hub.example/api/capabilities/detail?id=bad-loc') {
          detailCalls += 1;
          if (detailCalls === 1) {
            return new Response(JSON.stringify({ code: '0000', bo: { name: 'Cached Skill' } }), {
              status: 200,
              headers: { 'content-type': 'application/json' }
            });
          }
          return new Response(null, { status: 302, headers: { location: 'http://[invalid' } });
        }
        return new Response(null, { status: 404 });
      }
    });

    const redirected = await client.detail(source.key, 'rel');
    expect(redirected.name).toBe('Resolved Skill');
    expect(requestedUrls).toEqual([
      'https://hub.example/api/capabilities/detail?id=rel',
      'https://hub.example/api/capabilities/resolved-detail'
    ]);

    const fresh = await client.detail(source.key, 'bad-loc');
    expect(fresh.name).toBe('Cached Skill');
    expect(fresh.stale).toBe(false);

    const stale = await client.detail(source.key, 'bad-loc');
    expect(stale.name).toBe('Cached Skill');
    expect(stale.stale).toBe(true);
  });
});
