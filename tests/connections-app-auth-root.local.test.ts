import { randomBytes } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it } from 'vitest';
import { configSchema } from '@keeco/config';
import { startPersonalLocal } from './helpers/warm-personal-local.js';

it('offers actual application authentication on the trusted local root and refuses a later locked keyring', async () => {
  const root = await mkdtemp(join(tmpdir(), 'keeco-local-app-auth-'));
  const key = randomBytes(32);
  let locked = false;
  let host: Awaited<ReturnType<typeof startPersonalLocal>> | undefined;
  try {
    host = await startPersonalLocal(
      configSchema.parse({
        identity: {
          mode: 'local-default',
          localOrigin: 'http://127.0.0.1',
          cookieName: 'isolated_app_auth'
        },
        personal: { dataRoot: join(root, 'data') },
        artifacts: { directory: join(root, 'attachments') },
        logging: { level: 'silent' }
      }),
      {
        userTerminalHome: join(root, 'home'),
        repositoryHosting: {
          github: {
            transport: { get: async () => ({ status: 200, json: { id: 1, login: 'owner' } }) }
          }
        },
        hostKey: {
          state: async () => (locked ? 'locked' : 'available'),
          current: async () => ({ keyId: 'isolated', key }),
          historical: async () => null,
          close: async () => {}
        }
      }
    );
    const boot = await host.owners.bootstrap({ ip: '127.0.0.1', userAgent: 'isolated' });
    const headers = {
      host: '127.0.0.1',
      origin: 'http://127.0.0.1',
      cookie: `isolated_app_auth=${boot.token}`
    };
    const app = host.app;
    const save = (appType: 'personal' | 'product') =>
      app.inject({
        method: 'POST',
        url: '/api/v1/connections/apps',
        headers,
        payload: {
          providerId: 'feishu',
          appType,
          clientType: 'confidential',
          clientId: 'cli_isolated_test',
          clientSecret: 'isolated-app-secret',
          redirectUris: []
        }
      });
    const installations = async () => {
      const response = await app.inject({ url: '/api/v1/standard-plugins/installations', headers });
      expect(response.statusCode, response.body).toBe(200);
      return response
        .json<
          {
            revision: { packageKey: string };
            installation: { id: string; controlVersion: number };
          }[]
        >()
        .filter((row) => /\/(?:feishu|github)$/.test(row.revision.packageKey));
    };
    const initial = (await installations()).map((row) => row.revision.packageKey).sort();
    expect(initial).not.toContain('@keeco/plugins/feishu');
    expect(initial).not.toContain('@keeco/plugins/github');
    for (const url of ['/api/v1/connections/providers', '/api/v1/connections/apps'])
      expect((await app.inject({ url, headers })).statusCode).toBe(200);
    expect((await save('product')).statusCode).toBe(403);
    expect((await installations()).map((row) => row.revision.packageKey).sort()).toEqual(initial);
    const saved = await save('personal');
    expect(saved.statusCode, saved.body).toBe(200);
    const rows = await installations();
    expect(rows.map((row) => row.revision.packageKey).sort()).toEqual(
      [...initial, '@keeco/plugins/feishu'].sort()
    );
    const appId = saved.json().app.appId;
    expect(typeof appId, saved.body).toBe('string');
    const url = `/api/v1/connections/apps/${appId}/auth-methods`;
    const methods = await host.app.inject({ url, headers });
    expect(methods.statusCode, methods.body).toBe(200);
    expect(methods.json().methods).toContainEqual(
      expect.objectContaining({
        id: 'client-credentials',
        available: true,
        reason: null
      })
    );
    const pending = await host.app.inject({
      method: 'POST',
      url: '/api/v1/connections/attempts',
      headers,
      payload: {
        providerId: 'feishu',
        appId,
        authMethod: 'client-credentials',
        requestedScopes: ['tenant:tenant:readonly']
      }
    });
    expect(pending.statusCode, pending.body).toBe(200);
    expect(pending.json()).toMatchObject({
      authMethod: 'client-credentials',
      status: 'pending',
      step: { kind: 'confirm' }
    });
    expect(pending.body).not.toContain('isolated-app-secret');
    const cancelled = await host.app.inject({
      method: 'DELETE',
      url: '/api/v1/connections/attempts/' + pending.json().attemptId,
      headers
    });
    expect(cancelled.statusCode, cancelled.body).toBe(200);
    locked = true;
    const unavailable = await host.app.inject({ url, headers });
    expect(unavailable.statusCode, unavailable.body).toBe(503);
    expect(unavailable.json()).toMatchObject({
      error: { code: 'SERVICE_UNAVAILABLE', message: '本机密钥库暂不可用，请解锁或恢复后重试' }
    });
    expect(unavailable.headers['set-cookie']).toBeUndefined();
    locked = false;
    const recovered = await host.app.inject({ url, headers });
    expect(recovered.statusCode, recovered.body).toBe(200);
    expect(recovered.json().methods).toContainEqual(
      expect.objectContaining({
        id: 'client-credentials',
        available: true,
        reason: null
      })
    );
    const { id, controlVersion } = rows.find(
      (row) => row.revision.packageKey === '@keeco/plugins/feishu'
    )!.installation;
    const disabled = await app.inject({
      method: 'POST',
      url: `/api/v1/standard-plugins/installations/${id}/disable`,
      headers,
      payload: { expectedControlVersion: controlVersion }
    });
    expect(disabled.statusCode, disabled.body).toBe(200);
    expect((await save('personal')).statusCode).toBe(503);
    const connected = await app.inject({
      method: 'POST',
      url: '/api/v1/connections',
      headers,
      payload: {
        connectorId: 'github',
        account: { accessToken: 'fixture-token', operations: ['repository'] }
      }
    });
    expect(connected.statusCode, connected.body).toBe(201);
    expect((await installations()).map((row) => row.revision.packageKey).sort()).toEqual(
      [...initial, '@keeco/plugins/feishu', '@keeco/plugins/github'].sort()
    );
  } finally {
    locked = false;
    await host?.close();
    await rm(root, { recursive: true, force: true });
  }
});
