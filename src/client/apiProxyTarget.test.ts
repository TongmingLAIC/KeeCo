import { mkdir, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { resolve } from 'node:path';
import { runInNewContext } from 'node:vm';
import { createServer, loadConfigFromFile, normalizePath } from 'vite';
import { describe, expect, it, vi } from 'vitest';
import {
  allowHttpDevelopmentSessionCookies,
  localDevelopmentEntryPlugin,
  resolveApiProxyTarget
} from './apiProxyTarget';

describe('personal-local development entry', () => {
  async function visit(hostOrigin: string | null, page: string) {
    const server = await createServer({
      configFile: false,
      plugins: [localDevelopmentEntryPlugin(hostOrigin)],
      // HTML-only probes must leave the running workspace's dependency cache intact.
      optimizeDeps: { noDiscovery: true },
      server: { middlewareMode: true, hmr: false, watch: null },
      appType: 'custom'
    });
    try {
      const html = await server.transformIndexHtml('/profile', '<html><head></head></html>');
      const location = new URL(page);
      let destination = page;
      const context = {
        location: {
          origin: location.origin,
          pathname: location.pathname,
          search: location.search,
          hash: location.hash,
          replace: (url: string) => {
            destination = url;
          }
        }
      };
      for (const match of html.matchAll(/<script\b([^>]*)>([\s\S]*?)<\/script>/g)) {
        if (!match[1].includes('src=')) runInNewContext(match[2], context);
      }
      return destination;
    } finally {
      await server.close();
    }
  }

  async function loadDevConfig() {
    const root = import.meta.dirname;
    vi.stubEnv('KEECO_DEV_API_CONFIG', resolve(root, '../../config/example.yaml'));
    try {
      return await loadConfigFromFile(
        { command: 'serve', mode: 'development' },
        resolve(root, 'vite.config.ts')
      );
    } finally {
      vi.unstubAllEnvs();
    }
  }

  it('reloads the dev resolver when workspace exports change', async () => {
    const config = await loadDevConfig();
    const watched = config?.dependencies.map((file) => resolve(file));
    for (const name of ['plugins', 'contracts']) {
      expect(watched).toContain(
        resolve(import.meta.dirname, '../../packages', name, 'package.json')
      );
    }
  });

  it('recovers when tsc emits a new contracts module after its importer', async ({
    onTestFinished
  }) => {
    const repo = await realpath(await mkdtemp(resolve(tmpdir(), 'keeco-vite-contracts-')));
    onTestFinished(() => rm(repo, { recursive: true, force: true }));
    const root = resolve(repo, 'src/client');
    const dist = resolve(repo, 'packages/contracts/dist');
    await mkdir(root, { recursive: true });
    await mkdir(dist, { recursive: true });
    const entry = resolve(dist, 'index.js');
    await writeFile(entry, "export * from './new.js';");
    const config = await loadDevConfig();
    const server = await createServer({
      root,
      configFile: false,
      plugins: config?.config.plugins?.filter(
        (plugin) => plugin && 'name' in plugin && plugin.name === 'keeco-watch-contracts'
      ),
      optimizeDeps: { noDiscovery: true },
      server: { middlewareMode: true, hmr: false, fs: { allow: [repo] } }
    });
    onTestFinished(() => server.close());
    const transform = () =>
      server.environments.client.transformRequest('/@fs/' + normalizePath(entry));
    await expect(transform()).rejects.toThrow('Failed to resolve import "./new.js"');
    await vi.waitFor(() => expect(server.watcher.getWatched()[dist]).toContain('index.js'));
    await writeFile(resolve(dist, 'new.js'), 'export const value = 1;');
    await vi.waitFor(async () => expect((await transform())?.code).toContain('/dist/new.js'));
  });

  it('opens the host browser origin from the Vite port while preserving navigation', async () => {
    expect(
      await visit('http://127.0.0.1:4310', 'http://localhost:5173/profile?tab=device#details')
    ).toBe('http://127.0.0.1:4310/profile?tab=device#details');
  });

  it.each(['http://127.0.0.1:4310', 'http://[::1]:4310'])(
    'does not redirect pages already served through the host at %s',
    async (origin) => {
      expect(await visit(origin, origin + '/profile')).toBe(origin + '/profile');
    }
  );

  it('leaves account-backed Web development on its own origin', async () => {
    expect(await visit(null, 'http://localhost:5173/profile')).toBe(
      'http://localhost:5173/profile'
    );
  });
});

describe('development API proxy contract', () => {
  it('resolves HTTP(S) targets and rejects non-HTTP or relative targets', () => {
    expect(resolveApiProxyTarget(' https://api.example.com/ ')).toBe('https://api.example.com');
    for (const target of ['', '/api', 'file:///tmp/api', 'ws://localhost', 'invalid']) {
      expect(() => resolveApiProxyTarget(target)).toThrow('API 代理目标必须是绝对 HTTP(S) URL');
    }
  });

  it('keeps session protections while adapting Secure for the HTTP development origin', () => {
    const response = {
      headers: {
        'set-cookie': [
          'session=value; Secure; HttpOnly; SameSite=Lax; Path=/',
          'other=value; secure'
        ],
        'cache-control': 'public'
      }
    };
    allowHttpDevelopmentSessionCookies({
      on(event, listener) {
        expect(event).toBe('proxyRes');
        listener(response);
      }
    });
    expect(response.headers['set-cookie']).toEqual([
      'session=value; HttpOnly; SameSite=Lax; Path=/',
      'other=value'
    ]);
    expect(response.headers['cache-control']).toBe('no-store');
  });
});
