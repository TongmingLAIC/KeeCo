import { dropTestSchema } from './bounded-test-database.js';
import { createSessionGuard } from '../../apps/api/src/session-auth.js';
import { randomBytes } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { configSchema, loadConfig } from '@keeco/config';
import { createPool, migrate, postgresEngine } from '@keeco/storage';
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
  await migrate(pool, resolve('migrations'), schema);
  const accounts = new AccountIdentityService(pool, {
    sessionTtlMs: 8 * 3_600_000,
    rememberMeTtlMs: 30 * 86_400_000,
    throttle: new LoginThrottle({ maxAttempts: 5, lockoutMs: 900_000 })
  });
  cleanup.push(async () => accounts.close());
  const store = new SqlIdentityStore(postgresEngine(pool, { detached: true }), {
    purgeHost: purgePersonalHostData
  });
  const config = configSchema.parse({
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
  return { app, built, pool, config, accounts, identity, store, directory };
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
  const response = await app.inject({
    method: 'POST',
    url: '/api/v1/auth/management-session',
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
