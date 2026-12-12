import { configSchema } from '@keeco/config';
import { randomBytes } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it } from 'vitest';
import { startPersonalLocal } from './helpers/warm-personal-local.js';

it('removes old store reads and writes for the authenticated local owner while retaining plugin resource operations', async () => {
  const root = await mkdtemp(join(tmpdir(), 'keeco-retired-store-'));
  const key = randomBytes(32);
  let host: Awaited<ReturnType<typeof startPersonalLocal>> | undefined;
  try {
    host = await startPersonalLocal(
      configSchema.parse({
        server: { host: '127.0.0.1', port: 4310 },
        identity: {
          mode: 'local-default',
          localOrigin: 'http://127.0.0.1',
          cookieName: 'isolated_retired_store'
        },
        personal: {
          dataRoot: join(root, 'data'),
          externalAgents: {
            codex: null,
            claudeCode: null,
            opencode: null,
            zcode: null,
            workbuddy: null
          }
        },
        artifacts: { directory: join(root, 'attachments') },
        logging: { level: 'silent' }
      }),
      {
        userTerminalHome: join(root, 'terminal-home'),
        hostKey: {
          id: 'retired-store-test',
          state: async () => 'available' as const,
          current: async () => ({ keyId: 'isolated', key }),
          historical: async () => null,
          close: async () => {}
        }
      }
    );
    const boot = await host.owners.bootstrap({ ip: '127.0.0.1', userAgent: 'retired-store-test' });
    const headers = {
      host: '127.0.0.1',
      origin: 'http://127.0.0.1',
      cookie: `isolated_retired_store=${boot.token}`
    };
    for (const url of [
      '/api/v1/standard-plugins/package-archive',
      '/api/v1/app-store/items',
      '/api/v1/app-store/installations',
      '/api/v1/plugin-market/catalog',
      '/api/v1/plugin-market/offers',
      '/api/v1/plugin-market/installations',
      '/api/v1/plugin-market/runtime-controls',
      '/api/self/v1/plugin/configurations',
      '/api/v1/agents/candidates/plugin-resolutions/from-market',
      '/api/v1/workflows/candidates/plugin-resolutions/from-market'
    ]) {
      for (const method of ['GET', 'POST'] as const) {
        const response = await host.app.inject({
          method,
          url,
          headers,
          ...(method === 'POST' ? { payload: {} } : {})
        });
        expect(response.statusCode, `${method} ${url}: ${response.body}`).toBe(404);
      }
    }
    const store = await host.app.inject({ url: '/api/v1/plugin-resources/items', headers });
    expect(store.statusCode, store.body).toBe(200);
    expect(store.json()).toEqual([]);
    const runtime = await host.app.inject({ url: '/api/v1/session-plugins', headers });
    expect(runtime.statusCode, runtime.body).toBe(200);
  } finally {
    await host?.close();
    await rm(root, { recursive: true, force: true });
  }
}, 60_000);
