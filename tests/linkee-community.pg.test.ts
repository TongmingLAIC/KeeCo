import { randomBytes } from 'node:crypto';
import { existsSync } from 'node:fs';
import { expect, it } from 'vitest';
import { accountCookie, accountWorld } from './helpers/account-world.js';

it.skipIf(!existsSync(process.env.KEECO_TEST_DATABASE_CONFIG ?? '.local/test-database.yaml'))(
  'isolates Web accounts when disabling or enabling the built-in community connection',
  { timeout: 120000 },
  async () => {
    const cleanup: (() => Promise<unknown>)[] = [];
    try {
      const { app } = await accountWorld(cleanup, 'linkee', {
        secrets: { masterKey: randomBytes(32).toString('base64') }
      });
      async function register(email: string) {
        const response = await app.inject({
          method: 'POST',
          url: '/api/v1/auth/register',
          payload: { email, password: 'Linkee-test-account-123' }
        });
        expect(response.statusCode, response.body).toBe(201);
        return { cookie: accountCookie(response), origin: 'http://localhost' };
      }
      const owner = await register('community-owner@example.test');
      const other = await register('community-other@example.test');
      const url = '/api/v1/linkee-community';
      const state = async (headers: typeof owner) => {
        const result = await app.inject({ url, headers });
        expect(result.statusCode, result.body).toBe(200);
        return result.json();
      };
      expect((await app.inject({ url })).statusCode).toBe(401);
      const installations = '/api/v1/standard-plugins/installations';
      async function control(action: 'enable' | 'disable') {
        const { installation, revision } = (
          await app.inject({ url: installations, headers: owner })
        )
          .json()
          .find(
            (row: { revision: { packageKey: string } }) =>
              row.revision.packageKey === '@keeco/plugins/linkee-community'
          );
        const result = await app.inject({
          method: 'POST',
          url: installations + '/' + installation.id + '/' + action,
          headers: owner,
          payload: {
            expectedControlVersion: installation.controlVersion,
            ...(action === 'enable' ? { approvedDigest: revision.digest } : {})
          }
        });
        expect(result.statusCode, result.body).toBe(200);
      }
      const catalog = await app.inject({ url: url + '?mode=installed', headers: owner });
      expect(catalog.statusCode, catalog.body).toBe(200);
      expect(catalog.json()).toEqual({ enabled: false });
      expect(await state(other)).toMatchObject({ enabled: true, account: null });
      expect(await state(owner)).toMatchObject({
        enabled: true,
        credentialStorage: true,
        account: null
      });
      await control('disable');
      expect(await state(owner)).toMatchObject({ enabled: false });
      expect(await state(other)).toMatchObject({ enabled: true });
      await control('enable');
      expect(await state(owner)).toMatchObject({ enabled: true });
    } finally {
      for (const close of cleanup.reverse()) await close();
    }
  }
);
