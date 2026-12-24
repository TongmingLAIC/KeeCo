import { randomBytes } from 'node:crypto';
import { existsSync } from 'node:fs';
import { expect, it } from 'vitest';
import { buildApp } from '../apps/api/src/app.js';
import { accountCookie, accountWorld } from './helpers/account-world.js';
import { testDatabaseConfigPath } from './helpers/bounded-test-database.js';

const testPg = it.skipIf(!existsSync(testDatabaseConfigPath));

async function owner(cleanup: (() => Promise<unknown>)[]) {
  const transport = { get: async () => ({ status: 200, json: { id: 1, login: 'owner' } }) };
  const world = await accountWorld(
    cleanup,
    'web_first_use',
    { secrets: { masterKey: randomBytes(32).toString('base64') } },
    { repositoryHosting: { github: { transport }, gitee: { transport } } }
  );
  const registered = await world.app.inject({
    method: 'POST',
    url: '/api/v1/auth/register',
    payload: { email: 'owner@example.test', password: 'Isolated-First-Use-2026' }
  });
  expect(registered.statusCode, registered.body).toBe(201);
  const headers = {
    cookie: accountCookie(registered),
    host: 'localhost',
    origin: 'http://localhost'
  };
  const installations = async () => {
    const response = await world.app.inject({
      url: '/api/v1/standard-plugins/installations',
      headers
    });
    expect(response.statusCode, response.body).toBe(200);
    return response.json() as {
      revision: { packageKey: string };
      installation: { id: string; controlVersion: number };
    }[];
  };
  return { ...world, headers, installations };
}

testPg.each(['github', 'gitee'])(
  'prepares only %s on explicit connection',
  async (connectorId) => {
    const cleanup: (() => Promise<unknown>)[] = [];
    try {
      const { app, headers, installations } = await owner(cleanup);
      for (const url of ['/api/v1/connectors', `/api/v1/connectors/${connectorId}/authorization`]) {
        const response = await app.inject({ url, headers });
        expect(response.statusCode, response.body).toBe(200);
      }
      expect(await installations()).toEqual([]);
      const connect = () =>
        app.inject({
          method: 'POST',
          url: '/api/v1/connections',
          headers,
          payload: {
            connectorId,
            account: { accessToken: 'fixture-token', operations: ['repository'] }
          }
        });
      const connected = await connect();
      expect(connected.statusCode, connected.body).toBe(201);
      const rows = await installations();
      expect(rows.map((row) => row.revision.packageKey)).toEqual([`@keeco/plugins/${connectorId}`]);
      const { id, controlVersion } = rows[0]!.installation;
      const disabled = await app.inject({
        method: 'POST',
        headers,
        url: `/api/v1/standard-plugins/installations/${id}/disable`,
        payload: { expectedControlVersion: controlVersion }
      });
      expect(disabled.statusCode, disabled.body).toBe(200);
      expect((await connect()).statusCode).toBe(503);
      const providerId = connectorId === 'github' ? 'gitee' : 'github';
      const saved = await app.inject({
        method: 'POST',
        url: '/api/v1/connections/apps',
        headers,
        payload: {
          providerId,
          appType: 'personal',
          clientType: 'public',
          clientId: 'fixture',
          redirectUris: ['http://localhost/api/v1/connections/oauth/callback']
        }
      });
      expect(saved.statusCode, saved.body).toBe(200);
      const start = (appId: string) =>
        app.inject({
          method: 'POST',
          url: '/api/v1/connections/attempts',
          headers,
          payload: { providerId, appId, authMethod: 'oauth-pkce' }
        });
      expect((await start(id)).statusCode).toBe(404);
      expect(await installations()).toHaveLength(1);
      const begun = await start(saved.json().app.appId);
      expect(begun.statusCode, begun.body).toBe(200);
      expect(begun.json()).toMatchObject({
        providerId,
        authMethod: 'oauth-pkce',
        status: 'pending',
        step: { kind: 'open-url' }
      });
      expect((await installations()).map((row) => row.revision.packageKey)).toContain(
        `@keeco/plugins/${providerId}`
      );
    } finally {
      for (const close of cleanup.reverse()) await close();
    }
  },
  120_000
);

testPg(
  'a live replica recognizes newly activated, stopped and re-enabled sessions',
  async () => {
    const cleanup: (() => Promise<unknown>)[] = [];
    try {
      const { app, config, headers, installations } = await owner(cleanup);
      const replica = await buildApp(config);
      cleanup.push(() => replica.app.close());
      await replica.app.ready();
      const sessions = (server: typeof app) => server.inject({ url: '/api/v1/sessions', headers });
      const initial = await sessions(app);
      expect(initial.statusCode, initial.body).toBe(200);
      const { id, controlVersion } = (await installations())[0]!.installation;
      const read = await sessions(replica.app);
      expect(read.statusCode, read.body).toBe(200);
      const change = async (action: string, expectedControlVersion: number) => {
        const result = await app.inject({
          method: 'POST',
          url: `/api/v1/standard-plugins/installations/${id}/${action}`,
          headers,
          payload: { expectedControlVersion }
        });
        expect(result.statusCode, result.body).toBe(200);
        return result.json().controlVersion;
      };
      const paused = await change('disable', controlVersion);
      expect((await sessions(replica.app)).statusCode).toBe(503);
      await change('enable', paused);
      expect((await sessions(replica.app)).statusCode).toBe(200);
      expect((await installations()).map((row) => row.installation.id)).toEqual([id]);
      const active = async () => {
        const ui = await replica.app.inject({ url: '/api/v1/ui-plugins', headers });
        expect(ui.statusCode, ui.body).toBe(200);
        return ui
          .json()
          .bindings.some(
            (row: { pluginKey: string; active: boolean }) =>
              row.pluginKey === 'keeco.monitor' && row.active
          );
      };
      expect(await active()).toBe(false);
      const monitor = await app.inject({ url: '/api/v1/agent-activity/monitor', headers });
      expect(monitor.statusCode, monitor.body).toBe(200);
      expect(await active()).toBe(true);
    } finally {
      for (const close of cleanup.reverse()) await close();
    }
  },
  120_000
);
