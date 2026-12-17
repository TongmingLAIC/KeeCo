import { existsSync } from 'node:fs';
import { afterEach, describe, expect, it } from 'vitest';
import type { FastifyInstance } from 'fastify';
import WebSocket from 'ws';
import { configSchema } from '@keeco/config';
import { generateMasterKey } from '@keeco/secrets';
import { buildApp } from '../apps/api/src/app.js';
import { accountWorld, accountCookie } from './helpers/account-world.js';

// Production no longer mounts the retired collaboration transports. Exercise
// the current account presence transport; historical command/roster semantics
// remain covered by collaboration-ws-session.test.ts's explicit compat fixture.
const cleanup: (() => Promise<unknown>)[] = [];
afterEach(async () => {
  for (const close of cleanup.splice(0).reverse()) await close();
});
const describePg = existsSync('.local/test-database.yaml') ? describe : describe.skip;
const PRESENCE = '/api/v1/account/devices/presence';

async function world() {
  const w = await accountWorld(cleanup, 'authz', { secrets: { masterKey: generateMasterKey() } });
  const registered = await w.app.inject({
    method: 'POST',
    url: '/api/v1/auth/register',
    payload: { email: 'guard@example.test', password: 'guard-password-1' }
  });
  expect(registered.statusCode, registered.body).toBe(201);
  return { ...w, cookie: accountCookie(registered) };
}
async function listenBase(server: FastifyInstance) {
  await server.listen({ port: 0, host: '127.0.0.1' });
  const address = server.server.address();
  if (!address || typeof address === 'string') throw new Error('TCP listener required');
  return `127.0.0.1:${address.port}`;
}
function connect(url: string, headers: Record<string, string>) {
  return new Promise<{ socket: WebSocket; opened: boolean; status?: number }>((resolve, reject) => {
    const socket = new WebSocket(url, { headers, handshakeTimeout: 2000 });
    const timer = setTimeout(() => {
      socket.terminate();
      reject(new Error('Upgrade did not settle'));
    }, 2500);
    cleanup.push(async () => {
      clearTimeout(timer);
      socket.terminate();
    });
    const finish = (opened: boolean, status?: number) => {
      clearTimeout(timer);
      resolve({ socket, opened, ...(status === undefined ? {} : { status }) });
    };
    socket.once('open', () => finish(true));
    socket.once('unexpected-response', (request, response) => {
      finish(false, response.statusCode);
      response.resume();
      request.destroy();
    });
    socket.on('error', () => finish(false));
  });
}

describePg('account session enforcement in production composition', () => {
  it('requires an account credential for business reads and a separate credential for management', async () => {
    const { app, cookie } = await world();
    for (const path of [
      '/api/v1/runs',
      '/api/v1/imports',
      '/api/v1/models',
      '/api/v1/model-providers',
      '/api/v1/monitor/events'
    ]) {
      expect((await app.inject({ url: path })).statusCode, path).toBe(401);
    }
    const me = await app.inject({ url: '/api/v1/me', headers: { cookie } });
    expect(me.statusCode).toBe(200);
    for (const path of ['/api/v1/monitor/events', '/api/v1/identity/members-governance']) {
      const denied = await app.inject({ url: path, headers: { cookie } });
      expect(denied.statusCode, denied.body).toBe(403);
      expect(denied.json().error.code).toBe('management_session_required');
    }
    for (const method of ['GET', 'POST'] as const) {
      const retired = await app.inject({
        method,
        url: '/api/v1/collaborations',
        headers: { cookie }
      });
      expect(retired.statusCode).toBe(404);
    }
  });

  it('keeps public health and login configuration open and unknown prefixes at 404', async () => {
    const { app } = await world();
    for (const path of ['/health/live', '/api/v1/system', '/api/public/v1/login-config']) {
      expect((await app.inject({ url: path })).statusCode, path).toBe(200);
    }
    expect((await app.inject({ url: '/api/v1/collaborationsx' })).statusCode).toBe(404);
  });

  it('rejects anonymous and foreign-origin upgrades, admitting valid account presence only', async () => {
    const { app, cookie } = await world();
    const base = await listenBase(app);
    const anonymous = await connect(`ws://${base}${PRESENCE}`, { origin: `http://${base}` });
    expect(anonymous).toMatchObject({ opened: false, status: 401 });
    const foreign = await connect(`ws://${base}${PRESENCE}`, {
      cookie,
      origin: 'https://evil.example.test'
    });
    expect(foreign).toMatchObject({ opened: false, status: 403 });
    const own = await connect(`ws://${base}${PRESENCE}`, { cookie, origin: `http://${base}` });
    expect(own.opened).toBe(true);
    own.socket.close();
    const client = await connect(`ws://${base}${PRESENCE}`, { cookie });
    expect(client.opened).toBe(true);
    client.socket.close();
    const retired = await connect(`ws://${base}/api/self/v1/collaboration-runtime-channel`, {
      cookie
    });
    expect(retired.opened).toBe(false);
  });

  it('refuses a revoked account session and closes established sockets promptly at shutdown', async () => {
    const { app, cookie } = await world();
    const base = await listenBase(app);
    const connection = await connect(`ws://${base}${PRESENCE}`, { cookie });
    expect(connection.opened).toBe(true);
    const closed = new Promise<void>((resolve) => connection.socket.once('close', () => resolve()));
    const logout = await app.inject({
      method: 'POST',
      url: '/api/v1/auth/logout',
      headers: { cookie }
    });
    expect(logout.statusCode).toBe(200);
    const rejected = await connect(`ws://${base}${PRESENCE}`, { cookie });
    expect(rejected).toMatchObject({ opened: false, status: 401 });
    await app.close();
    await closed;
  });
});

it('does not authenticate a no-database request from an unissued cookie', async () => {
  const { app } = await buildApp(configSchema.parse({ logging: { level: 'silent' } }));
  cleanup.push(() => app.close());
  const result = await app.inject({
    url: '/api/v1/me',
    headers: { cookie: 'keeco_session=unissued' }
  });
  expect(result.statusCode).toBe(503);
  expect(result.json()).not.toHaveProperty('accountId');
  expect(result.cookies).toEqual([]);
});
