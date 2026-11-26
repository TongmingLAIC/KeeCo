// Read-only documentation bridge for a release window in which live model
// streams prevent restarting the primary API. No database, workers or secrets.
import assert from 'node:assert/strict';
import { access } from 'node:fs/promises';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import Fastify from 'fastify';
import helmet from '@fastify/helmet';
import { registerDocumentation } from '../../apps/api/dist/documentation.js';
import { readCheckoutRelease } from '../lib/release-receipt.mjs';

export async function buildDocumentationHost({
  upstream,
  directory = 'dist/documentation',
  release
}) {
  const origin = new URL(upstream);
  assert.ok(['http:', 'https:'].includes(origin.protocol));
  assert.ok(
    !origin.username &&
      !origin.password &&
      !origin.search &&
      !origin.hash &&
      origin.pathname === '/'
  );
  await access(resolve(directory, 'index.html'));
  const app = Fastify({ logger: false });
  await app.register(helmet, {
    contentSecurityPolicy: {
      directives: {
        defaultSrc: ["'self'"],
        scriptSrc: ["'self'", "'wasm-unsafe-eval'"],
        styleSrc: ["'self'", "'unsafe-inline'", 'https://cdn.jsdelivr.net'],
        fontSrc: ["'self'", 'data:', 'https://cdn.jsdelivr.net'],
        imgSrc: ["'self'", 'data:', 'blob:'],
        frameAncestors: ["'self'"],
        objectSrc: ["'none'"],
        upgradeInsecureRequests: null
      }
    }
  });
  const unavailable = (request, reply, status = 503) =>
    reply.code(status).send({
      error: {
        code: status === 401 ? 'AUTHENTICATION_REQUIRED' : 'AUTHENTICATION_UNAVAILABLE',
        message: status === 401 ? 'Authentication required' : 'Authentication unavailable',
        requestId: request.id
      }
    });
  await registerDocumentation(app, resolve(directory), {
    async require(request, reply) {
      if (!request.headers.cookie) return unavailable(request, reply, 401);
      let response;
      try {
        response = await fetch(new URL('/api/v1/me', origin), {
          headers: { accept: 'application/json', cookie: request.headers.cookie },
          redirect: 'manual',
          signal: AbortSignal.timeout(5000)
        });
        if (response.status === 401 || response.status === 403) {
          await response.body?.cancel();
          return unavailable(request, reply, response.status);
        }
        const principal = await response.json();
        if (
          response.status !== 200 ||
          typeof principal?.id !== 'string' ||
          principal.status !== 'active'
        ) {
          return unavailable(request, reply);
        }
      } catch {
        return unavailable(request, reply);
      }
      return null;
    }
  });
  app.get('/health/ready', async (_request, reply) => {
    try {
      const response = await fetch(new URL('/health/ready', origin), {
        redirect: 'manual',
        signal: AbortSignal.timeout(3000)
      });
      await response.body?.cancel();
      if (response.status !== 200) return reply.code(503).send({ ready: false });
      return { ready: true, release, surface: 'documentation' };
    } catch {
      return reply.code(503).send({ ready: false });
    }
  });
  return app;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const release = readCheckoutRelease({ fallback: 'development' });
  const directory = process.env.KEECO_DOCS_DIR ?? 'dist/documentation';
  const host = process.env.KEECO_DOCS_HOST ?? '0.0.0.0';
  const port = Number(process.env.KEECO_DOCS_PORT ?? 4310);
  const app = await buildDocumentationHost({ upstream: process.argv[2], directory, release });
  for (const signal of ['SIGINT', 'SIGTERM'])
    process.once(signal, () => {
      void app.close();
    });
  await app.listen({ host, port });
}
