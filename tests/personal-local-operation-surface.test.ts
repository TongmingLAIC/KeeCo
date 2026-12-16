import { consoleFixture } from './helpers/console-plugins.js';
import { isolatedHostKey } from './helpers/isolated-host-key.js';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it } from 'vitest';
import { loadConfig } from '@keeco/config';
import type { PersonalLocalRuntime } from '../apps/api/src/local-entry.js';
import { startPersonalLocal } from './helpers/warm-personal-local.js';

it('preserves the local owner without publishing or granting web management consoles', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'keeco-operation-surface-'));
  let runtime: PersonalLocalRuntime | undefined;
  try {
    const path = join(directory, 'local.yaml');
    await writeFile(
      path,
      [
        'logging:',
        '  level: silent',
        'identity:',
        '  mode: local-default',
        '  localOrigin: http://127.0.0.1',
        '  cookieName: keeco_operation_surface_test',
        'personal:',
        `  dataRoot: ${join(directory, 'data')}`,
        'artifacts:',
        `  directory: ${join(directory, 'attachments')}`,
        ''
      ].join('\n')
    );
    const { config: consolePlugins } = await consoleFixture(directory);
    runtime = await startPersonalLocal(
      { ...(await loadConfig(path)), consolePlugins },
      {
        hostKey: isolatedHostKey(),
        admissionRuns: true
      }
    );
    const bootstrap = await runtime.owners.bootstrap({
      ip: '127.0.0.1',
      userAgent: 'isolated-operation-test'
    });
    const headers = {
      host: '127.0.0.1',
      cookie: `keeco_operation_surface_test=${bootstrap.token}`
    };
    for (const url of ['/api/v1/me', '/api/center/v1/me']) {
      const response = await runtime.app.inject({ url, headers });
      expect(response.statusCode).toBe(200);
      expect(response.json()).toMatchObject({
        productSurface: 'application',
        managementAvailable: false,
        roles: ['system_admin'],
        kind: 'local-owner',
        ownerId: bootstrap.owner.ownerId
      });
    }
    const again = await runtime.owners.bootstrap({
      ip: '127.0.0.1',
      userAgent: 'isolated-operation-test'
    });
    expect(again.owner.ownerId).toBe(bootstrap.owner.ownerId);
    const endpoint = '/api/v1/auth/management-session';
    const scopes = await runtime.app.inject({ url: endpoint, headers });
    expect(scopes.statusCode).toBe(200);
    expect(scopes.json()).toMatchObject({
      active: null,
      scopes: [],
      consolePlugins: [],
      consoleInstallations: [],
      platformConsoleInstalled: false
    });
    for (const tenantId of ['', bootstrap.owner.tenantId]) {
      for (const purpose of [undefined, 'console-installation']) {
        const denied = await runtime.app.inject({
          method: 'POST',
          url: endpoint,
          headers: { ...headers, origin: 'http://127.0.0.1' },
          payload: { tenantId, purpose }
        });
        expect(denied.statusCode, denied.body).toBe(403);
      }
    }
    for (const url of [
      '/api/center/v1/tenants',
      '/api/v1/users',
      '/api/v1/system/local-performance'
    ]) {
      const guarded = await runtime.app.inject({
        url,
        headers: { ...headers, 'x-keeco-credential-audience': 'management' }
      });
      expect(guarded.statusCode, guarded.body).toBe(403);
    }
    const selfUsage = await runtime.app.inject({
      url: '/api/self/v1/usage/statistics?sections=totals,trend_basic,by_model',
      headers
    });
    expect(selfUsage.statusCode, selfUsage.body).toBe(200);
    expect(selfUsage.json()).toMatchObject({
      scope: 'self',
      tenantId: bootstrap.owner.tenantId,
      userId: bootstrap.owner.userId,
      totals: { requestCount: 0 },
      meta: { pendingDeliveryEvents: 0 }
    });
    expect((await runtime.app.inject({ url: '/api/v1/me', headers })).statusCode).toBe(200);
  } finally {
    try {
      await runtime?.close();
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  }
}, 90000);
