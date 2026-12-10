import { expect, it } from 'vitest';
import { openWarmPersonalLocal } from './helpers/warm-personal-local.js';
import { stopHostPlugin } from './helpers/host-plugin.js';

it('opens the group store on the first authorized route and stops access with its installation', async () => {
  const { host, cleanup } = await openWarmPersonalLocal('default', { cookieName: 'starmap_local' });
  try {
    const db = host.runtime.context.sqliteDatabase;
    const table = () =>
      db.query("SELECT name FROM sqlite_master WHERE name='starmap_agent_groups'");
    expect((await table()).rows).toEqual([]);
    const url = '/api/v1/starmap/agent-groups';
    const origin = 'http://127.0.0.1';
    const headers = { host: '127.0.0.1', origin };
    expect((await host.app.inject({ url, headers })).statusCode).toBe(401);
    expect((await table()).rows).toEqual([]);
    const owner = await host.owners.bootstrap({ ip: '127.0.0.1', userAgent: 'starmap-test' });
    const auth = { ...headers, cookie: 'starmap_local=' + owner.token };
    const response = await host.app.inject({ url, headers: auth });
    expect(response.statusCode, response.body).toBe(200);
    const directory = response.json();
    expect(directory).toMatchObject({ groups: [], canManage: true });
    expect((await table()).rows).toHaveLength(1);
    const created = await host.app.inject({
      url,
      headers: auth,
      method: 'POST',
      payload: {
        name: '协作组',
        memberIds: directory.candidates.slice(0, 1).map((row: { id: string }) => row.id)
      }
    });
    expect(created.statusCode, created.body).toBe(200);
    expect((await host.app.inject({ url, headers: auth })).json().groups).toEqual([
      created.json().group
    ]);
    await stopHostPlugin(host, 'starmap');
    expect((await host.app.inject({ url, headers: auth })).statusCode).toBe(403);
  } finally {
    await cleanup();
  }
}, 300_000);
