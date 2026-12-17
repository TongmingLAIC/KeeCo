// Full application UI review against the current workspace and an isolated TEST schema.
import assert from 'node:assert/strict';
import { newEntityId } from '@keeco/ids';
import { randomBytes } from 'node:crypto';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { resolve } from 'node:path';
import http from 'node:http';
import { configSchema, loadConfig } from '@keeco/config';
import { createPool, migrate } from '@keeco/storage';
import { buildApp } from '../../apps/api/dist/app.js';
import { consoleFixture } from '../../tests/helpers/console-plugins.ts';
const schema = `ui_system_${randomBytes(8).toString('hex')}`;
const uiUpstream = process.env.UI_SYSTEM_VITE_ORIGIN || 'http://127.0.0.1:5173';
assert.equal(new URL(uiUpstream).hostname, '127.0.0.1');
assert.equal(new URL(uiUpstream).protocol, 'http:');
const directory = mkdtempSync(resolve(tmpdir(), 'keeco-ui-system-'));
let pool, app, bridge, closing;
async function close() {
  if (closing) return closing;
  closing = (async () => {
    bridge?.closeAllConnections();
    if (bridge?.listening) await new Promise((done) => bridge.close(done));
    await app?.close();
    try {
      if (pool) await pool.query(`DROP SCHEMA IF EXISTS "${schema}" CASCADE`);
    } finally {
      await pool?.end();
      rmSync(directory, { recursive: true, force: true });
    }
    console.log(JSON.stringify({ cleaned: true, schema }));
  })();
  return closing;
}
for (const signal of ['SIGINT', 'SIGTERM'])
  process.once(signal, () => void close().then(() => process.exit(0)));
try {
  const base = await loadConfig('.local/test-database.yaml');
  assert.ok(base.database, 'Dedicated TEST database is required');
  const connection = new URL(base.database.connectionString);
  assert.equal(connection.hostname, '127.0.0.1');
  assert.equal(connection.port, '55432');
  connection.searchParams.set('options', `-c search_path=${schema} -c transaction_timeout=30s`);
  const database = {
    ...base.database,
    connectionString: connection.toString(),
    schema,
    maxConnections: 6
  };
  pool = createPool(database, () => {});
  await migrate(pool, resolve('migrations'), schema);
  const consoles = await consoleFixture(directory, ['platform-console', 'tenant-console']);
  ({ app } = await buildApp(
    configSchema.parse({
      consolePlugins: consoles.config,
      database,
      server: { host: '127.0.0.1', port: 4346 },
      artifacts: { directory },
      identity: { cookieName: `keeco_${schema}` },
      secrets: { masterKey: randomBytes(32).toString('base64') },
      dev: { ui: { upstream: uiUpstream } },
      logging: { level: 'silent' }
    })
  ));
  const sessions = {};
  const accounts = {};
  const tenants = {};
  const accountIds = {};
  async function managementSession(role, cookie, tenantId = tenants[role]) {
    const result = await app.inject({
      method: 'POST',
      url: '/api/v1/auth/management-session',
      headers: { cookie, origin: 'http://localhost' },
      payload: { password: accounts[role].password, tenantId }
    });
    assert.ok([200, 201].includes(result.statusCode), result.body);
    const cookies = result.headers['set-cookie'];
    return (
      cookie +
      '; ' +
      (Array.isArray(cookies) ? cookies : [cookies]).map((c) => c.split(';')[0]).join('; ')
    );
  }
  for (const role of ['personal', 'admin', 'enterprise']) {
    const email = `ui-${role}@example.test`;
    const password = randomBytes(24).toString('base64url');
    accounts[role] = { email, password };
    const result = await app.inject({
      method: 'POST',
      url: '/api/v1/auth/register',
      payload: {
        email,
        password,
        displayName:
          role === 'personal'
            ? '界面验收个人账号'
            : role === 'enterprise'
              ? '界面验收企业管理员'
              : '界面验收管理账号'
      }
    });
    assert.equal(result.statusCode, 201, result.body);
    accountIds[role] = result.json().accountId;
    const cookies = result.headers['set-cookie'];
    sessions[role] = (Array.isArray(cookies) ? cookies : [cookies])
      .map((c) => c.split(';')[0])
      .join('; ');
  }
  const organizationId = newEntityId();
  await pool.query(
    "INSERT INTO identity_tenants(id,name,kind,status) VALUES($1,'独立界面验收企业','organization','active')",
    [organizationId]
  );
  // Explicit memberships refer to the existing accounts, without creating a
  // second account or promoting a personal membership into a management scope.
  for (const [role, code] of [
    ['admin', 'system_admin'],
    ['enterprise', 'tenant_admin']
  ]) {
    const memberId = newEntityId();
    const tenantId = role === 'admin' ? '' : organizationId;
    tenants[role] = tenantId;
    await pool.query(
      `INSERT INTO identity_users(id,tenant_id,email,display_name,status,roles,password_hash,created_at,updated_at) VALUES($1,$2,$3,$4,'active',$5,'!',now(),now())`,
      [memberId, tenantId, `member-${role}@example.test`, `界面验收${role}`, JSON.stringify([code])]
    );
    await pool.query(
      `INSERT INTO identity_user_roles(user_id,role_id) SELECT $1,id FROM identity_roles WHERE code=$2 AND NOT deleted`,
      [memberId, code]
    );
    await pool.query(
      `INSERT INTO identity_account_memberships(user_id,account_id,tenant_id) VALUES($1,$2,$3)`,
      [memberId, accountIds[role], tenantId]
    );
    await consoles.install(pool, tenantId);
  }
  await app.listen({ host: '127.0.0.1', port: 4346 });
  bridge = http.createServer(async (req, res) => {
    const url = new URL(req.url, 'http://127.0.0.1:4347');
    if (['/__review/personal', '/__review/admin', '/__review/enterprise'].includes(url.pathname)) {
      const role = url.pathname.split('/').at(-1);
      // Re-authenticate after logout tests instead of reviving a revoked session.
      const login = await app.inject({
        method: 'POST',
        url: '/api/v1/auth/login',
        payload: accounts[role]
      });
      if (login.statusCode !== 200) {
        res.writeHead(502);
        res.end('Isolated sign-in failed');
        return;
      }
      const cookies = login.headers['set-cookie'];
      sessions[role] = (Array.isArray(cookies) ? cookies : [cookies])
        .map((c) => c.split(';')[0])
        .join('; ');
      if (role !== 'personal') sessions[role] = await managementSession(role, sessions[role]);
      res.writeHead(302, {
        'Set-Cookie': sessions[role].split('; ').map((c) => `${c}; Path=/; HttpOnly; SameSite=Lax`),
        Location:
          role === 'admin'
            ? '/platform'
            : role === 'enterprise'
              ? `/console?tid=${organizationId}`
              : '/'
      });
      res.end();
      return;
    }
    const proxy = http.request(
      {
        hostname: '127.0.0.1',
        port: 4346,
        path: req.url,
        method: req.method,
        headers: { ...req.headers, host: '127.0.0.1:4347' }
      },
      (response) => {
        res.writeHead(response.statusCode, response.headers);
        response.pipe(res);
      }
    );
    proxy.on('error', () => {
      res.writeHead(502);
      res.end('Isolated API unavailable');
    });
    req.pipe(proxy);
  });
  await new Promise((done) => bridge.listen(4347, '127.0.0.1', done));
  writeFileSync(
    '.local/control-audit/browser-environment.json',
    JSON.stringify(
      {
        schema,
        directory,
        organizationId,
        personal: 'http://127.0.0.1:4347/__review/personal',
        admin: 'http://127.0.0.1:4347/__review/admin',
        enterprise: 'http://127.0.0.1:4347/__review/enterprise'
      },
      null,
      2
    )
  );
  console.log(
    JSON.stringify({
      ready: true,
      schema,
      personal: 'http://127.0.0.1:4347/__review/personal',
      admin: 'http://127.0.0.1:4347/__review/admin',
      enterprise: 'http://127.0.0.1:4347/__review/enterprise'
    })
  );
} catch (error) {
  console.error(error);
  await close();
  process.exitCode = 1;
}
