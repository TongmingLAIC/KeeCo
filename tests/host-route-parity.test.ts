import { randomBytes } from 'node:crypto';
import { existsSync } from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { FastifyInstance } from 'fastify';
import { configSchema, loadConfig } from '@keeco/config';
import { createPool, migrate } from '@keeco/storage';
import { buildApp } from '../apps/api/src/app.js';
import { startPersonalLocal } from './helpers/warm-personal-local.js';
import { dropTestSchema } from './helpers/bounded-test-database.js';

const pgConfig = resolve(process.env.KEECO_TEST_DATABASE_CONFIG ?? '.local/test-database.yaml');

/**
 * Route families both hosts mount through the shared management composition
 * (apps/api/src/management-application.ts) plus the health probes. A route
 * missing on one side is a composition drift, not a permission difference.
 */
const SHARED_ROUTES: ReadonlyArray<readonly [string, string]> = [
  ['GET', '/health/live'],
  ['GET', '/health/ready'],
  ['GET', '/api/v1/org/profile'],
  ['GET', '/api/v1/users'],
  ['POST', '/api/v1/tags/list'],
  ['GET', '/api/v1/usage/statistics'],
  ['GET', '/api/v1/ops/instances-runtime'],
  ['GET', '/api/v1/ops/service-monitor'],
  ['GET', '/api/v1/sandboxes'],
  ['GET', '/api/center/v1/ops/service-monitor'],
  ['GET', '/api/center/v1/tenants'],
  ['GET', '/api/v1/org/import/template']
];

function expectSharedRoutes(app: FastifyInstance, host: string): void {
  for (const [method, url] of SHARED_ROUTES) {
    expect(
      app.hasRoute({ method: method as 'GET' | 'POST', url }),
      `${host} is missing ${method} ${url}`
    ).toBe(true);
  }
}

describe('host route parity', () => {
  let root: string;
  let local: Awaited<ReturnType<typeof startPersonalLocal>>;

  beforeAll(async () => {
    root = await mkdtemp(join(tmpdir(), 'keeco-host-parity-'));
    const key = randomBytes(32);
    local = await startPersonalLocal(
      configSchema.parse({
        identity: {
          mode: 'local-default',
          localOrigin: 'http://127.0.0.1',
          cookieName: 'isolated_host_parity'
        },
        personal: { dataRoot: join(root, 'data') },
        artifacts: { directory: join(root, 'attachments') },
        logging: { level: 'silent' }
      }),
      {
        admissionRuns: true,
        userTerminalHome: join(root, 'home'),
        hostKey: {
          id: 'isolated',
          state: async () => 'available' as const,
          current: async () => ({ keyId: 'isolated', key }),
          historical: async () => null,
          close: async () => {}
        }
      }
    );
  }, 120_000);

  afterAll(async () => {
    await local?.close();
    if (root) await rm(root, { recursive: true, force: true });
  });

  it('personal-local host exposes every shared route family', () => {
    expectSharedRoutes(local.app, 'personal-local');
  });

  it.skipIf(!existsSync(pgConfig))(
    'web host exposes the same shared route families',
    async () => {
      const config = await loadConfig(pgConfig);
      if (!config.database) throw new Error('Independent TEST database required');
      const schema = `host_parity_${randomBytes(8).toString('hex')}`;
      const connection = new URL(config.database.connectionString);
      connection.searchParams.set('options', `-c search_path=${schema} -c transaction_timeout=30s`);
      const database = { ...config.database, schema, connectionString: connection.toString() };
      const directory = await mkdtemp(join(tmpdir(), 'keeco-host-parity-web-'));
      const pool = createPool(database, () => {});
      let app: FastifyInstance | undefined;
      try {
        await migrate(pool, resolve('migrations'), schema);
        const built = await buildApp(
          configSchema.parse({
            database,
            artifacts: { directory },
            logging: { level: 'silent' },
            identity: { cookieName: `keeco_session_${schema}` }
          })
        );
        app = built.app;
        expectSharedRoutes(app, 'web');
        expectSharedRoutes(local.app, 'personal-local');
      } finally {
        await app?.close();
        try {
          await dropTestSchema(pool, schema);
        } finally {
          await pool.end();
          await rm(directory, { recursive: true, force: true });
        }
      }
    },
    180_000
  );
});
