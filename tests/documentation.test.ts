import Fastify from 'fastify';
import { describe, expect, it } from 'vitest';
import { registerDocumentationRedirects } from '../apps/api/src/documentation.js';

describe('documentation redirects', () => {
  it('preserves document paths without forwarding workspace query parameters', async () => {
    const app = Fastify();
    registerDocumentationRedirects(app, 'https://keeco.ac.cn');
    try {
      const urls = [
        ['/docs', '/docs/'],
        ['/docs/', '/docs/'],
        ['/docs/app/aaas', '/docs/app/aaas'],
        ['/docs/app/coding-agent/codex?tid=workspace-1', '/docs/app/coding-agent/codex']
      ] as const;
      for (const [url, destination] of urls) {
        const response = await app.inject({ method: 'GET', url });
        expect(response.statusCode).toBe(302);
        expect(response.headers.location).toBe('https://keeco.ac.cn' + destination);
        expect(response.headers['referrer-policy']).toBe('no-referrer');
        expect(response.headers['cache-control']).toBe('no-store');
      }
    } finally {
      await app.close();
    }
  });

  it('uses the configured origin and keeps redirects inside the docs prefix', async () => {
    const app = Fastify();
    registerDocumentationRedirects(app, 'http://127.0.0.1:4320');
    try {
      const head = await app.inject({ method: 'HEAD', url: '/docs/app/' });
      expect(head.headers.location).toBe('http://127.0.0.1:4320/docs/app/');
      expect(head.body).toBe('');
      for (const url of ['/docs/%2e%2e/settings', '/docs/..%5csettings', '/docs-site/']) {
        expect((await app.inject({ method: 'GET', url })).statusCode, url).toBe(404);
      }
    } finally {
      await app.close();
    }
  });
});
