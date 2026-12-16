import { randomBytes } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import WebSocket from 'ws';
import { expect, it, vi } from 'vitest';
import { configSchema } from '@keeco/config';
import { startPersonalLocal } from './helpers/warm-personal-local.js';

// Both owner bootstraps mount the real plugin catalog before opening their sockets.
it('rejects unowned upgrades and closes a local host with active interaction sockets', async () => {
  const root = await mkdtemp(join(tmpdir(), 'interaction-lifecycle-'));
  const key = randomBytes(32);
  const host = await startPersonalLocal(
    configSchema.parse({
      logging: { level: 'silent' },
      personal: { dataRoot: join(root, 'data') },
      artifacts: { directory: join(root, 'attachments') },
      identity: {
        mode: 'local-default',
        localOrigin: 'http://127.0.0.1',
        cookieName: 'isolated_ws'
      }
    }),
    {
      admissionRuns: true,
      hostKey: {
        id: 'isolated',
        state: async () => 'available',
        current: async () => ({ keyId: 'isolated', key }),
        historical: async () => null,
        close: async () => {}
      }
    }
  );
  const sockets: WebSocket[] = [];
  const connect = (path: string, headers: Record<string, string> = {}) => {
    const socket = new WebSocket(
      `ws://127.0.0.1:${host.port}${path}`,
      'keeco.interaction-view.v1',
      { headers: { host: '127.0.0.1', ...headers }, handshakeTimeout: 2000 }
    );
    sockets.push(socket);
    socket.on('error', () => {});
    return socket;
  };
  const closed = (socket: WebSocket) =>
    new Promise<void>((resolve, reject) => {
      const timer = setTimeout(
        () => reject(new Error(`Socket did not close: ${socket.url}`)),
        3000
      );
      socket.once('close', () => {
        clearTimeout(timer);
        resolve();
      });
    });
  try {
    const login = await host.owners.bootstrap({ ip: null, userAgent: 'lifecycle' });
    const headers = { origin: 'http://127.0.0.1', cookie: `isolated_ws=${login.token}` };
    await closed(connect('/api/v1/unsupported-presence', headers));
    await closed(connect('/unknown', headers));
    await closed(
      connect('/api/v1/interactions/view', { ...headers, origin: 'https://untrusted.invalid' })
    );
    await closed(connect('/api/v1/interactions/view', { origin: headers.origin }));
    const live = connect('/api/v1/interactions/view', headers);
    await new Promise<void>((resolve, reject) => {
      live.once('open', resolve);
      live.once('error', reject);
    });
    const ended = closed(live);
    await host.runtime.context.sqliteDatabase.query(
      'UPDATE host_access_sessions SET revoked_at=? WHERE revoked_at IS NULL',
      [new Date().toISOString()]
    );
    await ended;
    expect(live.readyState).toBe(WebSocket.CLOSED);
    const replacement = await host.owners.bootstrap({
      ip: null,
      userAgent: 'lifecycle replacement'
    });
    const valid = {
      ...headers,
      cookie: `isolated_ws=${replacement.token}`
    };
    const next = connect('/api/v1/interactions/view', valid);
    await new Promise<void>((resolve, reject) => {
      next.once('open', resolve);
      next.once('error', reject);
    });
    const drain = Promise.withResolvers<void>();
    const stop = host.maintenance.stop.bind(host.maintenance);
    vi.spyOn(host.maintenance, 'stop').mockImplementationOnce(async () => {
      await stop();
      await drain.promise;
    });
    const shutdown = closed(next);
    const closing = host.close();
    try {
      await shutdown;
      const late = connect('/api/v1/interactions/view', valid);
      const opened = vi.fn();
      late.once('open', opened);
      await closed(late);
      expect(opened).not.toHaveBeenCalled();
    } finally {
      drain.resolve();
      await closing;
    }
    expect(next.readyState).toBe(WebSocket.CLOSED);
  } finally {
    for (const socket of sockets) if (socket.readyState !== WebSocket.CLOSED) socket.terminate();
    await host.close();
    await rm(root, { recursive: true, force: true });
  }
}, 120_000);
