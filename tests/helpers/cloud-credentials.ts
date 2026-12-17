import { consoleFixture } from './console-plugins.js';
import { randomBytes } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { configSchema, loadConfig } from '@keeco/config';
import { createPool } from '@keeco/storage';
import { generateMasterKey } from '@keeco/secrets';
import { buildApp } from '../../apps/api/src/app.js';
import { dropTestSchema, migrateTestSchema } from './bounded-test-database.js';

export async function cloudCredentialWorld(
  options: {
    uiUpstream?: string;
    tenantClient?: boolean;
    executionAuthority?: string;
    maxConnections?: number;
    artifacts?: false;
    modelProviderFetch?: typeof fetch;
    maxConnections?: number;
    pluginCommunity?: NonNullable<ReturnType<typeof configSchema.parse>['pluginCommunity']>;
    appStoreScanner?: { toolDirectory: string; tempDirectory: string };
  } = {}
) {
  if (options.uiUpstream && !/^http:\/\/127\.0\.0\.1:\d+$/.test(options.uiUpstream))
    throw new Error('Isolated UI upstream must be local');
  const loaded = await loadConfig(
    process.env['KEECO_TEST_DATABASE_CONFIG'] ?? '.local/test-database.yaml'
  );
  if (!loaded.database) throw new Error('Independent TEST database required');
  const schema = `management_credentials_${randomBytes(8).toString('hex')}`;
  const root = await mkdtemp(join(tmpdir(), 'keeco-management-test-'));
  const connection = new URL(loaded.database.connectionString);
  connection.searchParams.set('options', `-c search_path=${schema} -c transaction_timeout=30s`);
  const database = {
    ...loaded.database,
    ...(options.maxConnections === undefined ? {} : { maxConnections: options.maxConnections }),
    schema,
    connectionString: connection.toString()
  };
  const pool = createPool(database, () => {}, options.executionAuthority);
  const cookieName = `test_${schema}`;
  const cleanup = async () => {
    try {
      try {
        await dropTestSchema(pool, schema);
      } catch (error) {
        // Large migrated schemas may exceed the test server's lock table.
        // Release locks between tables; never broaden cleanup past this run.
        if ((error as { code?: string }).code !== '53200') throw error;
        const tables = await pool.query<{ tablename: string }>(
          'SELECT tablename FROM pg_tables WHERE schemaname=$1',
          [schema]
        );
        for (const { tablename } of tables.rows)
          await pool.query(
            `DROP TABLE IF EXISTS "${schema}"."${tablename.replaceAll('"', '""')}" CASCADE`
          );
        await dropTestSchema(pool, schema);
      }
    } finally {
      await pool.end();
      await rm(root, { recursive: true, force: true });
    }
  };
  try {
    await migrateTestSchema(pool, schema);
    const consoles = await consoleFixture(root, options.tenantClient ? ['tenant-console'] : []);
    const config = configSchema.parse({
      consolePlugins: consoles.config,
      database: { ...database, maxConnections: options.maxConnections ?? database.maxConnections },
      ...(options.pluginCommunity ? { pluginCommunity: options.pluginCommunity } : {}),
      ...(options.executionAuthority ? { runtime: { authority: options.executionAuthority } } : {}),
      ...(options.appStoreScanner ? { appStoreScanner: options.appStoreScanner } : {}),
      ...(options.artifacts === false ? {} : { artifacts: { directory: root } }),
      identity: { cookieName },
      logging: { level: 'silent' },
      secrets: { masterKey: generateMasterKey() },
      ...(options.uiUpstream ? { dev: { ui: { upstream: options.uiUpstream } } } : {})
    });
    const appOptions = options.modelProviderFetch
      ? { modelProviderFetch: options.modelProviderFetch }
      : {};
    let { app, runtime, runStore } = await buildApp(config, appOptions);
    const cookieOf = (response: { headers: Record<string, unknown> }, management = false) => {
      const value = response.headers['set-cookie'];
      const name = management ? `${cookieName}_management` : cookieName;
      const cookie = (Array.isArray(value) ? value : [value]).find(
        (item): item is string => typeof item === 'string' && item.startsWith(`${name}=`)
      );
      if (!cookie) throw new Error('Missing expected credential cookie');
      return cookie.split(';')[0]!;
    };
    return {
      get runtime() {
        return runtime;
      },
      get runStore() {
        return runStore;
      },
      get app() {
        return app;
      },
      async restart(whileClosed?: () => Promise<void>) {
        await app.close();
        await whileClosed?.();
        ({ app, runtime, runStore } = await buildApp(config, appOptions));
      },
      pool,
      installConsole: (tenantId: string) => consoles.install(pool, tenantId),
      cookieName,
      config,
      cookieOf,
      close: async () => {
        try {
          await app.close();
        } finally {
          await cleanup();
        }
      }
    };
  } catch (error) {
    await cleanup();
    throw error;
  }
}
