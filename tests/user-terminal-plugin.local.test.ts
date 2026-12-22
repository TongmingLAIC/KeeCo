import { randomBytes } from 'node:crypto';
import { mkdir, mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it } from 'vitest';
import { configSchema } from '@keeco/config';
import { hostOperatingSystem } from '@keeco/plugins/composition';
import { setHostPluginEnabled, stopHostPlugin } from './helpers/host-plugin.js';
import { startPersonalLocal } from './helpers/warm-personal-local.js';

it('seals personal shells to the active OS plugin and releases them on disable', async () => {
  const root = await mkdtemp(join(tmpdir(), 'keeco-local-terminal-'));
  const home = join(root, 'home');
  const key = randomBytes(32);
  let host: Awaited<ReturnType<typeof startPersonalLocal>> | undefined;
  try {
    await mkdir(home);
    host = await startPersonalLocal(
      configSchema.parse({
        identity: {
          mode: 'local-default',
          localOrigin: 'http://127.0.0.1',
          cookieName: 'isolated_terminal'
        },
        personal: { dataRoot: join(root, 'data') },
        artifacts: { directory: join(root, 'attachments') },
        logging: { level: 'silent' }
      }),
      {
        hostProfile: 'desktop',
        admissionRuns: true,
        userTerminalHome: home,
        hostKey: {
          id: 'isolated',
          state: async () => 'available',
          current: async () => ({ keyId: 'isolated', key }),
          historical: async () => null,
          userTerminalsAvailable: async () => true,
          close: async () => {}
        }
      }
    );
    const { app } = host;
    const boot = await host.owners.bootstrap({ ip: '127.0.0.1', userAgent: 'isolated' });
    const headers = {
      host: '127.0.0.1',
      origin: 'http://127.0.0.1',
      cookie: 'isolated_terminal=' + boot.token
    };
    const base = '/api/v1/user-terminals';
    const get = (suffix = '') => app.inject({ url: base + suffix, headers });
    const post = (payload: Record<string, unknown>, id?: string) =>
      app.inject({ method: 'POST', url: id ? base + '/' + id : base, headers, payload });
    const platform = hostOperatingSystem(process.platform);
    const environment = await get('/environment');
    if (platform !== 'macos' && platform !== 'windows') {
      expect(environment.statusCode, environment.body).toBe(503);
      return;
    }
    expect(environment.statusCode, environment.body).toBe(200);
    const shell = environment.json().shells[0].path;
    const input = { requestKey: 'first', shell };
    const created = await post(input);
    expect(created.statusCode, created.body).toBe(200);
    const { id } = created.json();
    const control = await post({ action: 'attach', takeControl: false }, id);
    expect(control.json().lease).toBeTruthy();
    const stopped = await stopHostPlugin(host, platform + '-terminal');
    expect((await get('/environment')).json().error.code).toBe('terminal_plugin_unavailable');
    expect((await get()).statusCode).toBe(503);
    expect((await post({ requestKey: 'disabled', shell })).statusCode).toBe(503);
    const db = host.runtime.context.sqliteDatabase;
    await expect
      .poll(
        async () =>
          (
            await db.query(
              "SELECT terminal_id FROM user_terminal_events WHERE event = 'closed' AND terminal_id = ?",
              [id]
            )
          ).rows.length
      )
      .toBe(1);
    await setHostPluginEnabled(host, stopped.id, true);
    expect((await get()).json().terminals).toEqual([]);
    expect((await post({ action: 'read' }, id)).statusCode).toBe(404);
    expect(
      (await post({ action: 'write', lease: control.json().lease, data: 'x' }, id)).statusCode
    ).toBe(404);
    expect((await post(input)).json().error.code).toBe('terminal_closed');
    const fresh = await post({ requestKey: 'second', shell });
    expect(fresh.statusCode, fresh.body).toBe(200);
    expect(fresh.json().id).not.toBe(id);
    expect((await post({ action: 'close' }, fresh.json().id)).statusCode).toBe(200);
  } finally {
    await host?.close();
    await rm(root, { recursive: true, force: true });
  }
}, 120000);
