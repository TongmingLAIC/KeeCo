import { describe, expect, it, vi } from 'vitest';
import {
  DefaultHubRedirectGuard,
  SkillHubClient,
  hubArchiveDigest,
  sanitizeHubUrl,
  type HubFilesystemView
} from '@keeco/skills';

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
    expect(() => client.verifyDeclared(download, filesystem)).toThrow('do not match');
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
