import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createReadStream } from 'node:fs';
import { gunzipSync } from 'node:zlib';
import { expect, it } from 'vitest';
import { SqliteDatabase } from '@keeco/storage';
import { openTestLocalOwner } from './helpers/local-owner.js';
import { createLocalHttpApp } from '../apps/api/src/app-core.js';

const LARGE = '压缩传输验证'.repeat(4096); // ~100KB of repetitive UTF-8 JSON text

async function openApp() {
  const directory = await mkdtemp(join(tmpdir(), 'keeco-http-compression-'));
  const db = await SqliteDatabase.open(join(directory, 'state.sqlite'));
  const owners = await openTestLocalOwner(db);
  const boot = await owners.bootstrap({ ip: null, userAgent: null });
  const app = await createLocalHttpApp({
    loggingLevel: 'silent',
    host: '127.0.0.1',
    origin: 'http://127.0.0.1',
    cookie: { name: 'isolated_http_compression', secure: false },
    owners,
    resolveActor: () => owners.current(),
    status: () => ({ mode: 'personal-local', stage: 'data', capabilities: [] })
  });
  const cookie = `isolated_http_compression=${boot.token}`;
  app.get('/api/v1/compression/large', async (_request, reply) => {
    return reply.header('content-type', 'application/json').send({ items: [LARGE] });
  });
  app.get('/api/v1/compression/small', async () => ({ items: ['one', 'two'] }));
  app.get(
    '/api/v1/compression/binary',
    // Mirrors the declared binary download routes (app-core registration note).
    { compress: false },
    async (_request, reply) => {
      return reply
        .header('content-type', 'application/octet-stream')
        .send(Buffer.alloc(64 * 1024, 7));
    }
  );
  app.get('/api/v1/compression/image', async (_request, reply) => {
    return reply.header('content-type', 'image/png').send(Buffer.alloc(64 * 1024, 8));
  });
  app.get('/api/v1/compression/events', async (_request, reply) => {
    return reply.header('content-type', 'text/event-stream').send(`data: ${LARGE}\n\n`);
  });
  app.get('/api/v1/compression/partial', async (_request, reply) => {
    return reply
      .code(206)
      .header('content-type', 'application/json')
      .header('content-range', `bytes 0-9/${LARGE.length}`)
      .send(LARGE.slice(0, 10));
  });
  const streamFile = join(directory, 'stream-source.json');
  await writeFile(streamFile, JSON.stringify({ items: [LARGE] }));
  app.get('/api/v1/compression/stream', async (_request, reply) => {
    return reply.header('content-type', 'application/json').send(createReadStream(streamFile));
  });
  return { app, db, directory, cookie };
}

it('compresses large JSON responses when the client accepts gzip', async () => {
  const { app, db, directory, cookie } = await openApp();
  try {
    const plain = await app.inject({
      url: '/api/v1/compression/large',
      headers: { host: '127.0.0.1', cookie, 'accept-encoding': 'identity' }
    });
    expect(plain.statusCode).toBe(200);
    expect(plain.headers['content-encoding']).toBeUndefined();
    const compressed = await app.inject({
      url: '/api/v1/compression/large',
      headers: { host: '127.0.0.1', cookie, 'accept-encoding': 'gzip' }
    });
    expect(compressed.statusCode).toBe(200);
    expect(compressed.headers['content-encoding']).toBe('gzip');
    const raw = plain.body.length;
    const encoded = compressed.rawPayload!.length;
    expect(encoded).toBeLessThan(raw);
    expect(gunzipSync(compressed.rawPayload!).toString('utf8')).toBe(plain.body);
  } finally {
    await app.close();
    await db.close();
    await rm(directory, { recursive: true, force: true });
  }
});

it('keeps sub-threshold responses and non-compressible payloads untouched', async () => {
  const { app, db, directory, cookie } = await openApp();
  try {
    const small = await app.inject({
      url: '/api/v1/compression/small',
      headers: { host: '127.0.0.1', cookie, 'accept-encoding': 'gzip' }
    });
    expect(small.statusCode).toBe(200);
    expect(small.headers['content-encoding']).toBeUndefined();
    expect(small.json()).toEqual({ items: ['one', 'two'] });

    const binary = await app.inject({
      url: '/api/v1/compression/binary',
      headers: { host: '127.0.0.1', cookie, 'accept-encoding': 'gzip' }
    });
    expect(binary.statusCode).toBe(200);
    expect(binary.headers['content-encoding']).toBeUndefined();
    expect(binary.rawPayload!.length).toBe(64 * 1024);

    // A non-exempt image type bypasses through the mime-db compressible flag.
    const image = await app.inject({
      url: '/api/v1/compression/image',
      headers: { host: '127.0.0.1', cookie, 'accept-encoding': 'gzip' }
    });
    expect(image.statusCode).toBe(200);
    expect(image.headers['content-encoding']).toBeUndefined();
    expect(image.rawPayload!.length).toBe(64 * 1024);

    const events = await app.inject({
      url: '/api/v1/compression/events',
      headers: { host: '127.0.0.1', cookie, 'accept-encoding': 'gzip' }
    });
    expect(events.statusCode).toBe(200);
    expect(events.headers['content-encoding']).toBeUndefined();

    const partial = await app.inject({
      url: '/api/v1/compression/partial',
      headers: { host: '127.0.0.1', cookie, 'accept-encoding': 'gzip' }
    });
    expect(partial.statusCode).toBe(206);
    expect(partial.headers['content-encoding']).toBeUndefined();
  } finally {
    await app.close();
    await db.close();
    await rm(directory, { recursive: true, force: true });
  }
});

it('compresses streamed file responses without corrupting the payload', async () => {
  const { app, db, directory, cookie } = await openApp();
  try {
    const response = await app.inject({
      url: '/api/v1/compression/stream',
      headers: { host: '127.0.0.1', cookie, 'accept-encoding': 'gzip' }
    });
    expect(response.statusCode).toBe(200);
    expect(response.headers['content-encoding']).toBe('gzip');
    expect(gunzipSync(response.rawPayload!).toString('utf8')).toBe(
      JSON.stringify({ items: [LARGE] })
    );
  } finally {
    await app.close();
    await db.close();
    await rm(directory, { recursive: true, force: true });
  }
});
