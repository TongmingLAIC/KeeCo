// Real API and workspace UI; synthetic accounts in an independent TEST schema.
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { configSchema, loadConfig } from '@keeco/config';
import { createPool, migrate } from '@keeco/storage';
import { newEntityId } from '@keeco/ids';
import { buildApp } from '../../apps/api/dist/app.js';
import { consoleFixture } from '../../tests/helpers/console-plugins.ts';

const test = await loadConfig('.local/test-database.yaml');
assert(test.database, 'Independent TEST database required');
const schema = `management_entry_${randomBytes(8).toString('hex')}`;
const directory = await mkdtemp(join(tmpdir(), 'keeco-management-entry-'));
const connection = new URL(test.database.connectionString);
connection.searchParams.set('options', `-c search_path=${schema} -c transaction_timeout=30s`);
const database = { ...test.database, schema, connectionString: connection.toString() };
const pool = createPool(database, () => {});
const cookieName = `test_${schema}`;
let app;
let closing;
function close() {
  return (closing ??= (async () => {
    try {
      await app?.close();
    } finally {
      try {
        await pool.query(`DROP SCHEMA IF EXISTS "${schema}" CASCADE`);
      } finally {
        await pool.end();
        await rm(directory, { recursive: true, force: true });
      }
    }
    console.log(JSON.stringify({ cleaned: true }));
  })());
}
process.once('SIGINT', () => void close());
process.once('SIGTERM', () => void close());
try {
  await migrate(pool, resolve('migrations'), schema);
  const consoles = await consoleFixture(directory, ['platform-console', 'tenant-console']);
  ({ app } = await buildApp(
    configSchema.parse({
      consolePlugins: consoles.config,
      database,
      server: { host: '127.0.0.1', port: 4378 },
      dev: { ui: { upstream: 'http://127.0.0.1:5173' } },
      artifacts: { directory },
      identity: { cookieName },
      secrets: { masterKey: randomBytes(32).toString('base64') },
      logging: { level: 'silent' }
    })
  ));
  for (const platform of [false, true]) {
    const email = platform ? 'platform-entry@example.test' : 'enterprise-entry@example.test';
    const registered = await app.inject({
      method: 'POST',
      url: '/api/v1/auth/register',
      payload: { email, password: 'Management-entry-isolated-123' }
    });
    assert.equal(registered.statusCode, 201, registered.body);
    const accountId = registered.json().accountId;
    const tenantId = platform ? '' : newEntityId();
    const memberId = newEntityId();
    if (!platform)
      await pool.query(
        "INSERT INTO identity_tenants(id,name,kind,status) VALUES($1,'隔离验收企业','organization','active')",
        [tenantId]
      );
    await pool.query(
      "INSERT INTO identity_users(id,tenant_id,email,display_name,status,roles,password_hash,created_at,updated_at) VALUES($1,$2,$3,'隔离验收管理员','active','[\"system_admin\"]','!',now(),now())",
      [memberId, tenantId, email]
    );
    await pool.query(
      "INSERT INTO identity_user_roles(user_id,role_id) SELECT $1,id FROM identity_roles WHERE code='system_admin' AND NOT deleted",
      [memberId]
    );
    await pool.query(
      'INSERT INTO identity_account_memberships(user_id,account_id,tenant_id) VALUES($1,$2,$3)',
      [memberId, accountId, tenantId]
    );
    // Preserve the reported mismatch: ordinary roles do not prove platform scope.
    await pool.query(
      'UPDATE identity_users SET roles=\'["system_admin"]\' WHERE id=(SELECT owner_user_id FROM identity_accounts WHERE id=$1)',
      [accountId]
    );
    const login = await app.inject({
      method: 'POST',
      url: '/api/v1/auth/login',
      payload: { email, password: 'Management-entry-isolated-123' }
    });
    assert.equal(login.statusCode, 200, login.body);
    const cookies = [].concat(login.headers['set-cookie'] ?? []);
    const cookie = cookies.find((value) => value.startsWith(`${cookieName}=`))?.split(';')[0];
    assert(cookie);
    await consoles.install(pool, tenantId);
    const scopes = await app.inject({
      url: '/api/v1/auth/management-session',
      headers: { cookie }
    });
    assert.equal(scopes.statusCode, 200, scopes.body);
    assert.deepEqual(
      scopes.json().scopes.map((scope) => scope.tenantId),
      [tenantId]
    );
    const issued = await app.inject({
      method: 'POST',
      url: '/api/v1/auth/management-session',
      headers: { cookie, origin: 'http://localhost' },
      payload: { tenantId: '' }
    });
    assert.equal(issued.statusCode, platform ? 200 : 403, issued.body);
  }
  await app.listen({ host: '127.0.0.1', port: 4378 });
  console.log(
    JSON.stringify({
      ready: true,
      url: 'http://127.0.0.1:4378',
      apiScopeChecks: 'passed',
      accounts: ['enterprise-entry@example.test', 'platform-entry@example.test'],
      password: 'Management-entry-isolated-123'
    })
  );
} catch (error) {
  await close();
  throw error;
}
