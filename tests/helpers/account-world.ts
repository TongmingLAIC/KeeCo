import { consoleFixture } from './console-plugins.js';
import { dropTestSchema, migrateTestSchema } from './bounded-test-database.js';
import { createSessionGuard } from '../../apps/api/src/session-auth.js';
import { randomBytes } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { configSchema, loadConfig } from '@keeco/config';
import { createPool, postgresEngine } from '@keeco/storage';
import {
  AccountIdentityService,
  AccountParticipationService,
  IdentityService,
  LoginThrottle,
  SqlIdentityStore,
  purgePersonalHostData
} from '@keeco/identity';
import { buildApp } from '../../apps/api/src/app.js';
import type { FastifyInstance } from 'fastify';

/** Real account authentication in a private TEST schema. Register cleanup
 * before migration/app startup so partial setup cannot leave data behind. */
export async function accountWorld(
  cleanup: (() => Promise<unknown>)[],
  prefix = 'account_test',
  settings: Record<string, unknown> = {},
  options: NonNullable<Parameters<typeof buildApp>[1]> = {}
) {
  const source = await loadConfig(
    process.env.KEECO_TEST_DATABASE_CONFIG ?? '.local/test-database.yaml'
  );
  if (!source.database) throw new Error('Independent TEST database required');
  if (!/^[a-z][a-z0-9_]{0,40}$/.test(prefix)) throw new Error('Invalid test schema prefix');
  const schema = `${prefix}_${randomBytes(8).toString('hex')}`;
  const connection = new URL(source.database.connectionString);
  connection.searchParams.set('options', `-c search_path=${schema} -c transaction_timeout=30s`);
  const database = { ...source.database, schema, connectionString: connection.toString() };
  const directory = await mkdtemp(join(tmpdir(), 'keeco-account-test-'));
  const pool = createPool(database, () => {});
  cleanup.push(async () => {
    try {
      await dropTestSchema(pool, schema);
    } finally {
      await pool.end();
      await rm(directory, { recursive: true, force: true });
    }
  });
  await migrateTestSchema(pool, schema);
  const accounts = new AccountIdentityService(pool, {
    sessionTtlMs: 8 * 3_600_000,
    rememberMeTtlMs: 30 * 86_400_000,
    throttle: new LoginThrottle({ maxAttempts: 5, lockoutMs: 900_000 })
  });
  cleanup.push(async () => accounts.close());
  const store = new SqlIdentityStore(postgresEngine(pool, { detached: true }), {
    purgeHost: purgePersonalHostData
  });
  const consoles = await consoleFixture(directory);
  const config = configSchema.parse({
    consolePlugins: consoles.config,
    ...settings,
    database,
    artifacts: { directory },
    identity: { cookieName: `keeco_${schema}` },
    logging: { level: 'silent' }
  });
  const identity = new IdentityService({ store, tenantId: config.runtime.tenantId });
  const built = await buildApp(config, options);
  const { app } = built;
  cleanup.push(() => app.close());
  return {
    app,
    built,
    pool,
    config,
    accounts,
    identity,
    store,
    directory,
    installConsole: (tenantId: string) => consoles.install(pool, tenantId)
  };
}

export function accountCookie(response: { headers: Record<string, unknown> }): string {
  const headers = response.headers['set-cookie'];
  const cookies = Array.isArray(headers) ? headers : [headers];
  const cookie = cookies.find(
    (value): value is string =>
      typeof value === 'string' && !value.split('=')[0]?.endsWith('_device')
  );
  if (!cookie) throw new Error('Account response did not set a session cookie');
  return cookie.split(';')[0]!;
}

export async function managementCookie(
  app: FastifyInstance,
  cookie: string,
  password: string,
  tenantId: string
) {
  const endpoint = '/api/v1/auth/management-session';
  const headers = { cookie, origin: 'http://localhost' };
  const status = (await app.inject({ url: endpoint, headers })).json();
  const target = status.consoleInstallations?.find(
    (item: { tenantId: string }) => item.tenantId === tenantId
  );
  if (target && !target.installed) {
    const offer = status.consolePlugins.find(
      (item: { installationScope: string }) => item.installationScope === 'enterprise'
    );
    const installer = await app.inject({
      method: 'POST',
      url: endpoint,
      headers,
      payload: { tenantId, purpose: 'console-installation' }
    });
    const changed = await app.inject({
      method: 'POST',
      url: endpoint + '/tenant-console',
      headers: { ...headers, cookie: cookie + '; ' + accountCookie(installer) },
      payload: {
        tenantId,
        installed: true,
        expectedRevision: target.revision,
        digest: offer.digest
      }
    });
    if (changed.statusCode !== 200)
      throw Error('Test console installation failed: ' + changed.body);
  }
  const response = await app.inject({
    method: 'POST',
    url: endpoint,
    headers: { cookie, origin: 'http://localhost' },
    payload: { password, tenantId }
  });
  if (response.statusCode !== 201 && response.statusCode !== 200)
    throw new Error(`Management credential refused: ${response.statusCode} ${response.body}`);
  return `${cookie}; ${accountCookie(response)}`;
}

/** Compose account authentication and the directory explicitly for protocol tests. */
export async function accountAuthority(
  cleanup: (() => Promise<unknown>)[],
  tenantId: string,
  sessionTtlMs = 3_600_000
) {
  const world = await accountWorld(cleanup, 'protocol_account');
  const identity = new IdentityService({ store: world.store, tenantId });
  const accounts = new AccountIdentityService(world.pool, {
    sessionTtlMs,
    rememberMeTtlMs: 86_400_000,
    throttle: new LoginThrottle({ maxAttempts: 5, lockoutMs: 900_000 })
  });
  cleanup.push(async () => accounts.close());
  const participation = new AccountParticipationService(world.pool);
  const guard = createSessionGuard({
    identity,
    accounts,
    participation,
    cookieName: world.config.identity.cookieName
  });
  return { ...world, identity, accounts, participation, guard };
}
