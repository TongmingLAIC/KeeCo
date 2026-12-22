import { existsSync } from 'node:fs';
import { expect, it } from 'vitest';
import { cloudCredentialWorld } from './helpers/cloud-credentials.js';

it.skipIf(!existsSync(process.env['KEECO_TEST_DATABASE_CONFIG'] ?? '.local/test-database.yaml'))(
  'isolates shared Web Bundle lifetimes by account and restores the original installations',
  { timeout: 180_000 },
  async () => {
    const world = await cloudCredentialWorld();
    const call = (cookie: string, url: string, payload?: object) =>
      world.app.inject({
        url,
        headers: { cookie, host: 'localhost', origin: 'http://localhost' },
        ...(payload ? { method: 'POST' as const, payload } : {})
      });
    try {
      const register = async (name: string) => {
        const response = await call('', '/api/v1/auth/register', {
          email: `${name}@bundles.example.test`,
          password: 'Isolated-Bundles-2026'
        });
        expect(response.statusCode, response.body).toBe(201);
        return world.cookieOf(response);
      };
      const first = await register('first'),
        second = await register('second');
      const installationKeys = async (cookie: string) => {
        const rows = await call(cookie, '/api/v1/standard-plugins/installations');
        expect(rows.statusCode, rows.body).toBe(200);
        return rows
          .json()
          .map((row: { revision: { packageKey: string } }) => row.revision.packageKey);
      };
      for (const url of [
        '/api/v1/me',
        '/api/v1/ui-plugins',
        '/api/self/v1/agent-center/agents/mine'
      ]) {
        const response = await call(first, url);
        expect(response.statusCode, response.body).toBe(200);
      }
      const catalog = await call(first, '/api/v1/standard-plugins/packages');
      expect(catalog.statusCode, catalog.body).toBe(200);
      expect(catalog.json().builtins).toContainEqual(expect.objectContaining({ key: 'sessions' }));
      expect(await installationKeys(first)).toEqual([]);
      const sessions = await call(first, '/api/v1/sessions');
      expect(sessions.statusCode, sessions.body).toBe(200);
      expect(await installationKeys(first)).toEqual(['@keeco/plugins/sessions']);
      expect(await installationKeys(second)).toEqual([]);
      const routes = [
        ['monitor', '/api/v1/agent-activity/monitor'],
        ['sessions', '/api/v1/sessions'],
        ['projects', '/api/v1/projects'],
        ['todos', '/api/v1/personal-todos'],
        ['notifications', '/api/v1/notifications']
      ] as const;
      // Files is a host-owned service, not an account-managed Bundle.
      const readableRoutes = [...routes.map(([, route]) => route), '/api/v1/files'];
      for (const route of readableRoutes) {
        const a = await call(first, route),
          b = await call(second, route);
        expect(a.statusCode, `${route}: ${a.body}`).toBe(200);
        expect(b.statusCode, `${route}: ${b.body}`).toBe(200);
      }
      for (const cookie of [first, second]) {
        const connect = await call(cookie, '/api/v1/account/device-access', {});
        expect(connect.statusCode, connect.body).toBe(200);
      }
      const list = await call(first, '/api/v1/standard-plugins/installations');
      expect(list.statusCode, list.body).toBe(200);
      const installations = list.json();
      const starmap = installations.find(
        (row: { revision: { packageKey: string } }) =>
          row.revision.packageKey === '@keeco/plugins/starmap'
      );
      expect(starmap?.installation.observedState).toBe('active');
      expect(
        installations.some(
          (row: { revision: { packageKey: string } }) =>
            row.revision.packageKey === '@keeco/plugins/device-link'
        )
      ).toBe(false);
      const uiActive = async (cookie: string, key: string) => {
        const state = await call(cookie, '/api/v1/ui-plugins');
        expect(state.statusCode, state.body).toBe(200);
        return state
          .json()
          .bindings.some(
            (binding: { pluginKey: string; active: boolean }) =>
              binding.pluginKey === key && binding.active
          );
      };
      const starmapActive = (cookie: string) => uiActive(cookie, 'keeco.starmap');
      expect(await uiActive(first, 'keeco.monitor')).toBe(true);
      expect(await starmapActive(first)).toBe(true);
      expect(await starmapActive(second)).toBe(true);
      const stopStarmap = await call(
        first,
        `/api/v1/standard-plugins/installations/${starmap.installation.id}/disable`,
        { expectedControlVersion: starmap.installation.controlVersion }
      );
      expect(stopStarmap.statusCode, stopStarmap.body).toBe(200);
      expect(await starmapActive(first)).toBe(false);
      expect(await starmapActive(second)).toBe(true);
      expect((await call(first, '/api/v1/account/device-access', {})).statusCode).toBe(503);
      expect((await call(second, '/api/v1/account/device-access', {})).statusCode).toBe(200);
      expect(
        installations.some(
          (row: { revision: { packageKey: string } }) =>
            row.revision.packageKey === '@keeco/plugins/files'
        )
      ).toBe(false);
      for (const [name, route] of routes) {
        const entry = installations.find(
          (row: { revision: { packageKey: string } }) =>
            row.revision.packageKey === `@keeco/plugins/${name}`
        );
        expect(entry).toBeTruthy();
        const path = `/api/v1/standard-plugins/installations/${entry.installation.id}`;
        const stopped = await call(first, path + '/disable', {
          expectedControlVersion: entry.installation.controlVersion
        });
        expect(stopped.statusCode, stopped.body).toBe(200);
        if (name === 'monitor') {
          expect(await uiActive(first, 'keeco.monitor')).toBe(false);
          expect(await uiActive(second, 'keeco.monitor')).toBe(true);
        }
        expect((await call(first, route)).statusCode).toBe(503);
        expect((await call(first, '/api/v1/files')).statusCode).toBe(200);
        expect((await call(second, route)).statusCode).toBe(200);
        const enabled = await call(first, path + '/enable', {
          expectedControlVersion: stopped.json().controlVersion
        });
        expect(enabled.statusCode, enabled.body).toBe(200);
        expect((await call(first, route)).statusCode).toBe(200);
        const foreign = await call(
          second,
          `/api/v1/plugins/installations/${entry.installation.id}/permissions`
        );
        expect([403, 404]).toContain(foreign.statusCode);
      }
      await world.restart();
      expect(await starmapActive(first)).toBe(false);
      expect(await starmapActive(second)).toBe(true);
      for (const route of readableRoutes) {
        expect((await call(first, route)).statusCode).toBe(200);
        expect((await call(second, route)).statusCode).toBe(200);
      }
      const after = (await call(first, '/api/v1/standard-plugins/installations')).json();
      expect(
        after.map((row: { installation: { id: string } }) => row.installation.id).sort()
      ).toEqual(
        installations.map((row: { installation: { id: string } }) => row.installation.id).sort()
      );
    } finally {
      await world.close();
    }
  }
);
