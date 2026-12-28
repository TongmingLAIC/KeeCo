import { createServer, type Server } from 'node:http';
import { connect } from 'node:net';
import { afterEach, describe, expect, it } from 'vitest';
import type { FastifyInstance } from 'fastify';
import { configSchema } from '@keeco/config';
import { buildApp } from '../apps/api/src/app.js';

const cleanup: (() => Promise<unknown>)[] = [];
afterEach(async () => {
  for (const close of cleanup.splice(0).reverse()) await close();
});

function devConfig(upstream: string) {
  return configSchema.parse({ logging: { level: 'silent' }, dev: { ui: { upstream } } });
}

/** Fake client dev server: answers ordinary requests with a marker and
 * upgrades with a 101 handshake plus a byte-for-byte echo. */
async function fakeUpstream(): Promise<{ server: Server; origin: string }> {
  const server = createServer((request, response) => {
    if (request.url?.startsWith('/api')) {
      response.statusCode = 599;
      response.end('upstream must never receive service paths');
      return;
    }
    response.setHeader('x-upstream-marker', 'vite-stand-in');
    response.end(`upstream:${request.method}:${request.url}`);
  });
  server.on('upgrade', (request, socket) => {
    socket.write(
      'HTTP/1.1 101 Switching Protocols\r\n' +
        'Upgrade: websocket\r\n' +
        'Connection: Upgrade\r\n' +
        '\r\n'
    );
    socket.pipe(socket);
    void request;
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  cleanup.push(() => new Promise((resolve) => server.close(() => resolve(undefined))));
  const address = server.address();
  if (address === null || typeof address === 'string') throw new Error('no port');
  return { server, origin: `http://127.0.0.1:${address.port}` };
}

async function gateway(upstream: string): Promise<FastifyInstance> {
  const built = await buildApp(devConfig(upstream));
  cleanup.push(() => built.app.close());
  await built.app.listen({ host: '127.0.0.1', port: 0 });
  const address = built.app.server.address();
  if (address === null || typeof address === 'string') throw new Error('no port');
  return built.app;
}

function rawUpgrade(port: number, path: string): Promise<{ statusLine: string; echo: string }> {
  return new Promise((resolve, reject) => {
    const socket = connect(port, '127.0.0.1');
    const fail = setTimeout(() => {
      socket.destroy();
      reject(new Error('upgrade timed out'));
    }, 2000);
    socket.on('error', (error) => {
      clearTimeout(fail);
      reject(error);
    });
    let statusLine = '';
    const received: Buffer[] = [];
    const onHandshake = () => {
      if (statusLine === '' || received.length === 0) return;
      clearTimeout(fail);
      socket.end();
      resolve({ statusLine, echo: Buffer.concat(received).toString('utf8') });
    };
    socket.on('data', (chunk: Buffer) => {
      if (statusLine === '') {
        const text = chunk.toString('utf8');
        statusLine = text.split('\r\n')[0]!;
        const rest = text.split('\r\n\r\n')[1];
        if (rest) received.push(Buffer.from(rest, 'utf8'));
        socket.write('ping-through-gateway');
      } else {
        received.push(chunk);
      }
      onHandshake();
    });
    socket.write(
      `GET ${path} HTTP/1.1\r\n` +
        'Host: 127.0.0.1\r\n' +
        'Upgrade: websocket\r\n' +
        'Connection: Upgrade\r\n' +
        'Sec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\n' +
        'Sec-WebSocket-Version: 13\r\n' +
        '\r\n'
    );
  });
}

function heldUpgrade(port: number, path: string): Promise<ReturnType<typeof connect>> {
  return new Promise((resolve, reject) => {
    const socket = connect(port, '127.0.0.1');
    const fail = setTimeout(() => {
      socket.destroy();
      reject(new Error('upgrade timed out'));
    }, 2000);
    socket.once('error', (error) => {
      clearTimeout(fail);
      reject(error);
    });
    socket.once('data', (chunk: Buffer) => {
      clearTimeout(fail);
      if (!chunk.toString('utf8').startsWith('HTTP/1.1 101')) {
        socket.destroy();
        reject(new Error('upgrade refused'));
        return;
      }
      resolve(socket);
    });
    socket.write(
      `GET ${path} HTTP/1.1\r\n` +
        'Host: 127.0.0.1\r\n' +
        'Upgrade: websocket\r\n' +
        'Connection: Upgrade\r\n' +
        'Sec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\n' +
        'Sec-WebSocket-Version: 13\r\n' +
        '\r\n'
    );
  });
}

describe('dev.ui configuration', () => {
  it('accepts an http upstream and rejects other shapes', () => {
    expect(
      configSchema.parse({ dev: { ui: { upstream: 'http://127.0.0.1:5173' } } }).dev.ui?.upstream
    ).toBe('http://127.0.0.1:5173');
    expect(
      configSchema.safeParse({ dev: { ui: { upstream: 'https://127.0.0.1:5173' } } }).success
    ).toBe(false);
    expect(
      configSchema.safeParse({ dev: { ui: { upstream: 'http://127.0.0.1:5173/' } } }).success
    ).toBe(false);
    expect(configSchema.safeParse({ dev: { ui: { upstream: 'not-a-url' } } }).success).toBe(false);
    expect(configSchema.parse({}).dev.ui).toBe(null);
  });
});

describe('single-port development proxy', () => {
  it('reports ui: dev-proxy and forwards pages to the upstream', async () => {
    const { origin } = await fakeUpstream();
    const app = await gateway(origin);
    const status = await app.inject({ url: '/api/v1/system' });
    expect((status.json() as { ui: string }).ui).toBe('dev-proxy');
    const port = (app.server.address() as { port: number }).port;
    const response = await fetch(`http://127.0.0.1:${port}/app/main.tsx`);
    expect(response.status).toBe(200);
    expect(response.headers.get('x-upstream-marker')).toBe('vite-stand-in');
    expect(await response.text()).toBe('upstream:GET:/app/main.tsx');
    const csp = response.headers.get('content-security-policy') ?? '';
    expect(csp).not.toMatch(/upgrade-insecure-requests/i);
    expect(csp).toMatch(/script-src 'self' 'wasm-unsafe-eval' 'unsafe-inline'/);
    expect(csp).not.toContain("'unsafe-eval'");
    expect(csp).toContain("connect-src 'self' ws://");
    expect(response.headers.get('strict-transport-security')).toBeNull();
  });

  it('keeps service paths on the gateway: unknown API routes 404 locally', async () => {
    const { origin } = await fakeUpstream();
    const app = await gateway(origin);
    const response = await app.inject({ method: 'POST', url: '/api/self/v1/session' });
    expect(response.statusCode).toBe(404);
    expect(response.json()).toEqual({
      error: {
        code: 'NOT_FOUND',
        message: '未找到该路由。',
        requestId: expect.any(String) as string
      }
    });
  });

  it('answers 502 with a stable error shape when the upstream is down', async () => {
    const app = await gateway('http://127.0.0.1:9');
    const response = await app.inject({ url: '/app/main.tsx' });
    expect(response.statusCode).toBe(502);
    expect((response.json() as { error: { code: string } }).error.code).toBe(
      'DEV_UI_UPSTREAM_UNAVAILABLE'
    );
  });

  it('bridges WebSocket upgrades for non-service paths only', async () => {
    const { origin } = await fakeUpstream();
    const app = await gateway(origin);
    const port = (app.server.address() as { port: number }).port;
    const forwarded = await rawUpgrade(port, '/__vite/hmr');
    expect(forwarded.statusLine).toBe('HTTP/1.1 101 Switching Protocols');
    expect(forwarded.echo).toBe('ping-through-gateway');
    await expect(rawUpgrade(port, '/api/self/v1/collaboration-channel')).rejects.toThrow();
  });

  it('owns and closes a persistent Vite HMR bridge during application shutdown', async () => {
    const { origin } = await fakeUpstream();
    const app = await gateway(origin);
    const port = (app.server.address() as { port: number }).port;
    const socket = await heldUpgrade(port, '/__vite/hmr');
    const socketClosed = new Promise<void>((resolve) => socket.once('close', () => resolve()));

    await new Promise<void>((resolve, reject) => {
      const timeout = setTimeout(() => reject(new Error('application close timed out')), 2_000);
      void app.close().then(
        () => {
          clearTimeout(timeout);
          resolve();
        },
        (error: unknown) => {
          clearTimeout(timeout);
          reject(error);
        }
      );
    });
    await socketClosed;
  });
});
