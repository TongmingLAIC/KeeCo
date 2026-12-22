import { randomBytes } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it } from 'vitest';
import { configSchema } from '@keeco/config';
import { startPersonalLocal } from './helpers/warm-personal-local.js';
import { setHostPluginEnabled, hostPluginBinding } from './helpers/host-plugin.js';

it('prepares the current sessions Bundle and reads its workspace without creating business objects', async () => {
  const root = await mkdtemp(join(tmpdir(), 'keeco-sessions-app-')),
    key = randomBytes(32);
  const config = configSchema.parse({
    identity: {
      mode: 'local-default',
      localOrigin: 'http://127.0.0.1',
      cookieName: 'isolated_sessions'
    },
    personal: { dataRoot: join(root, 'data') },
    artifacts: { directory: join(root, 'attachments') },
    logging: { level: 'silent' }
  });
  const options = {
    hostProfile: 'desktop' as const,
    admissionRuns: true,
    userTerminalHome: join(root, 'home'),
    hostKey: {
      id: 'isolated',
      state: async () => 'available' as const,
      current: async () => ({ keyId: 'isolated', key }),
      historical: async () => null,
      close: async () => {}
    }
  };
  let host: Awaited<ReturnType<typeof startPersonalLocal>> | undefined;
  try {
    host = await startPersonalLocal(config, options);
    const boot = await host.owners.bootstrap({ ip: '127.0.0.1', userAgent: 'isolated' });
    const headers = {
      host: '127.0.0.1',
      origin: 'http://127.0.0.1',
      cookie: `isolated_sessions=${boot.token}`
    };
    const get = (url: string) => host!.app.inject({ url, headers });
    const post = (url: string, payload: object) =>
      host!.app.inject({ method: 'POST', url, headers, payload });
    const before = await get('/api/v1/standard-plugins/installations');
    expect(before.statusCode, before.body).toBe(200);
    expect(before.json()).not.toContainEqual(
      expect.objectContaining({
        revision: expect.objectContaining({ packageKey: '@keeco/plugins/sessions' })
      })
    );
    const initialRead = await get('/api/v1/sessions');
    expect(initialRead.statusCode, initialRead.body).toBe(200);
    const activated = await get('/api/v1/standard-plugins/installations');
    expect(activated.json()).toContainEqual(
      expect.objectContaining({
        revision: expect.objectContaining({ packageKey: '@keeco/plugins/sessions' })
      })
    );
    const sessions = await hostPluginBinding(host!, 'sessions');
    const permissionPath = `/api/v1/plugins/installations/${sessions.installationId}/permissions`;
    const permissions = await get(permissionPath);
    expect(permissions.statusCode, permissions.body).toBe(200);
    expect(
      permissions
        .json()
        .capabilities.map((c: { id: string }) => c.id)
        .sort()
    ).toEqual([
      'sessions.create',
      'sessions.files.read',
      'sessions.files.write',
      'sessions.manage',
      'sessions.read',
      'sessions.send'
    ]);
    const database = () => host!.runtime.context.sqliteDatabase;
    const businessCounts = async () => {
      const counts: Record<string, number> = {};
      for (const table of [
        'sessions',
        'session_drafts',
        'session_submissions',
        'session_inputs',
        'agent_runs'
      ]) {
        counts[table] = (
          (await database().query(`SELECT COUNT(*) AS n FROM ${table}`)).rows[0] as { n: number }
        ).n;
      }
      return counts;
    };
    // Startup preparation itself must not hide side effects inside a nonzero baseline.
    expect(await businessCounts()).toEqual({
      sessions: 0,
      session_drafts: 0,
      session_submissions: 0,
      session_inputs: 0,
      agent_runs: 0
    });
    const detail = await get(`/api/v1/standard-plugins/installations/${sessions.installationId}`);
    expect(detail.statusCode, detail.body).toBe(200);
    expect(detail.json().control.phase).toBe('idle');
    expect(detail.json().installation.observedState).toBe('active');
    expect(detail.json().revision.packageKey).toBe('@keeco/plugins/sessions');
    expect(
      host!.pluginPlatform!.hostBundles!.ready(sessions.installationId, sessions.resourceId)
    ).toBe(true);
    const open = await get('/api/v1/sessions');
    expect(open.statusCode, open.body).toBe(200);
    expect(await businessCounts()).toEqual({
      sessions: 0,
      session_drafts: 0,
      session_submissions: 0,
      session_inputs: 0,
      agent_runs: 0
    });
    expect(
      (await post(`${permissionPath}/mode`, { capability: 'sessions.read', mode: 'deny' }))
        .statusCode
    ).toBe(410);
    expect((await get('/api/v1/sessions')).statusCode).toBe(200);
    await setHostPluginEnabled(host, sessions.installationId, false);
    await host.close();
    host = await startPersonalLocal(config, options);
    expect((await get('/api/v1/sessions')).statusCode).toBe(503);
    await setHostPluginEnabled(host, sessions.installationId, true);
    expect((await get('/api/v1/sessions')).statusCode).toBe(200);
    expect(await businessCounts()).toEqual({
      sessions: 0,
      session_drafts: 0,
      session_submissions: 0,
      session_inputs: 0,
      agent_runs: 0
    });
  } finally {
    // Root removal must happen even when close() itself fails; original errors propagate.
    try {
      await host?.close();
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  }
}, 120_000);
