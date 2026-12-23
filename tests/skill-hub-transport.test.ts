import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';
import { describe, expect, it, vi } from 'vitest';
const transport = vi.hoisted(() => ({ request: vi.fn() }));
vi.mock('node:https', async (original) => ({
  ...(await original<typeof import('node:https')>()),
  request: transport.request
}));
import { SkillHubClient } from '@keeco/skills';
import { desktopCommunityProxy } from '../apps/api/src/public-skill-network.js';

describe('Skill Hub production HTTPS DNS pinning', () => {
  it('uses the OS proxy only for the configured community origin and checks every redirect', async () => {
    const origin = 'https://linkee.ac.cn';
    const proxyUrl = 'http://127.0.0.1:7890';
    const resolve = vi.fn(async () => ({ proxyUrl }));
    const resolveHost = vi.fn(async () => [{ address: '198.18.1.48', family: 4 }]);
    const client = new SkillHubClient({
      sources: [{ key: 'community', origin }],
      communityProxy: desktopCommunityProxy(resolve),
      credentials: { resolveApiKey: async () => null },
      resolveHost,
      limits: { maxPackageBytes: 4 }
    });
    transport.request.mockReset().mockImplementation((options, onResponse) =>
      Object.assign(new EventEmitter(), {
        destroy() {},
        end() {
          const redirect = options.path.includes('version=2');
          const response = Object.assign(new PassThrough(), {
            statusCode: redirect ? 302 : 200,
            rawHeaders: redirect ? ['Location', 'https://cdn.example/skill.zip'] : [],
            complete: true
          });
          onResponse(response);
          response.end(options.path.includes('version=3') ? 'oversized' : 'data');
        }
      })
    );
    expect((await client.packageArchive('community', 'asset', '1')).bytes.length).toBe(4);
    expect(resolve).toHaveBeenCalledWith(origin + '/api/skills/package?id=asset&version=1');
    expect(transport.request.mock.calls[0]![0]).toMatchObject({
      hostname: 'linkee.ac.cn',
      servername: 'linkee.ac.cn',
      rejectUnauthorized: true,
      agent: { proxy: new URL(proxyUrl) }
    });
    await expect(client.packageArchive('community', 'asset', '2')).rejects.toMatchObject({
      code: 'hub_redirect_refused'
    });
    expect(resolveHost.mock.calls).toEqual([['cdn.example']]);
    await expect(client.packageArchive('community', 'asset', '3')).rejects.toMatchObject({
      code: 'hub_package_too_large'
    });
    expect(resolve).toHaveBeenCalledTimes(3);
  });

  it('keeps DIRECT and custom sources subject to public DNS checks', async () => {
    const resolve = vi.fn(async () => ({ proxyUrl: null }));
    const communityProxy = desktopCommunityProxy(resolve);
    for (const origin of ['https://linkee.ac.cn', 'https://linkee.ac.cn.example']) {
      const client = new SkillHubClient({
        sources: [{ key: 'community', origin }],
        communityProxy,
        credentials: { resolveApiKey: async () => null },
        resolveHost: async () => [{ address: '198.18.1.48', family: 4 }]
      });
      await expect(client.packageArchive('community', 'asset', '1')).rejects.toMatchObject({
        code: 'hub_redirect_refused'
      });
    }
    expect(resolve).toHaveBeenCalledOnce();
  });

  it('includes desktop proxy resolution in the request deadline', async () => {
    const client = new SkillHubClient({
      sources: [{ key: 'community', origin: 'https://linkee.ac.cn', timeoutMs: 25 }],
      communityProxy: desktopCommunityProxy(() => new Promise(() => {})),
      credentials: { resolveApiKey: async () => null }
    });
    await expect(client.packageArchive('community', 'asset', '1')).rejects.toMatchObject({
      code: 'hub_timeout'
    });
  });

  it('preserves HTTPS authority but supplies only the checked address to socket lookup', async () => {
    const resolveHost = vi.fn(async () => [{ address: '93.184.216.34', family: 4 }]);
    transport.request.mockImplementation((url, options, onResponse) => {
      expect(url.hostname).toBe('hub.example');
      expect(options.agent).toBe(false);
      const one = vi.fn();
      options.lookup('hub.example', {}, one);
      expect(one).toHaveBeenCalledWith(null, '93.184.216.34', 4);
      const all = vi.fn();
      options.lookup('hub.example', { all: true }, all);
      expect(all).toHaveBeenCalledWith(null, [{ address: '93.184.216.34', family: 4 }]);
      const request = Object.assign(new EventEmitter(), {
        write: vi.fn(),
        end() {
          const response = Object.assign(new PassThrough(), { statusCode: 200, headers: {} });
          onResponse(response);
          response.end('package bytes');
        }
      });
      return request;
    });
    const client = new SkillHubClient({
      sources: [{ key: 'community', origin: 'https://hub.example' }],
      credentials: {
        async resolveApiKey() {
          return null;
        }
      },
      resolveHost
    });
    expect((await client.packageArchive('community', 'asset', '1')).bytes).toEqual(
      new TextEncoder().encode('package bytes')
    );
    expect(resolveHost).toHaveBeenCalledTimes(1);
  });
});
