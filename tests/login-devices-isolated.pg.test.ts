import {
  boundedTestDatabase,
  dropTestSchema,
  migrateTestSchema
} from './helpers/bounded-test-database.js';
import { randomBytes } from 'node:crypto';
import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { resolve } from 'node:path';
import { once } from 'node:events';
import WebSocket from 'ws';
import { afterEach, describe, expect, it } from 'vitest';
import { configSchema, loadConfig } from '@keeco/config';
import { createPool, migrate, postgresEngine } from '@keeco/storage';
import { newEntityId } from '@keeco/ids';
import {
  AccountIdentityService,
  LoginThrottle,
  hashPassword,
  hashSessionToken,
  LoginDeviceService,
  SqlIdentityStore,
  describeLoginDevice
} from '@keeco/identity';
import { buildApp } from '../apps/api/src/app.js';

const cleanup: (() => Promise<unknown>)[] = [];
afterEach(async () => {
  for (const close of cleanup.splice(0).reverse()) await close();
});
function cookies(response: { headers: Record<string, unknown> }) {
  const header = response.headers['set-cookie'];
  return (Array.isArray(header) ? header : [header])
    .filter(Boolean)
    .map((v) => String(v).split(';')[0])
    .join('; ');
}
const desktop =
  'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 Chrome/140.0.0.0 Safari/537.36';
const phone =
  'Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) AppleWebKit/605.1.15 Version/18.0 Mobile/15E148 Safari/604.1';
async function world() {
  const config = await loadConfig('.local/test-database.yaml');
  if (!config.database) throw Error('Test database missing');
  const schema = 'login_devices_' + randomBytes(8).toString('hex');
  const database = boundedTestDatabase(config.database, schema);
  const directory = mkdtempSync(resolve(tmpdir(), 'keeco-login-devices-'));
  const pool = createPool(database, () => {});
  cleanup.push(async () => {
    try {
      await dropTestSchema(pool, schema);
    } finally {
      await pool.end();
      rmSync(directory, { recursive: true, force: true });
    }
  });
  await migrateTestSchema(pool, schema);
  const cookieName = 'keeco_' + schema;
  const { app } = await buildApp(
    configSchema.parse({
      database,
      identity: { cookieName },
      artifacts: { directory },
      logging: { level: 'silent' },
      secrets: { masterKey: randomBytes(32).toString('base64') }
    })
  );
  cleanup.push(() => app.close());
  await app.listen({ host: '127.0.0.1', port: 0 });
  const address = app.server.address();
  if (!address || typeof address === 'string') throw Error('Missing server');
  const url = `ws://127.0.0.1:${address.port}/api/v1/account/devices/presence`;
  async function connect(cookie: string) {
    const ws = new WebSocket(url, { headers: { cookie } });
    cleanup.push(async () => {
      ws.terminate();
    });
    await once(ws, 'open');
    return ws;
  }
  const email = 'devices@example.test',
    password = 'Devices-isolated-123';
  const login = (cookie = '', ua = desktop, otherEmail = email) =>
    app.inject({
      method: 'POST',
      url: '/api/v1/auth/login',
      headers: { cookie, 'user-agent': ua, 'x-forwarded-for': '203.0.113.99' },
      remoteAddress: '198.51.100.30',
      payload: { email: otherEmail, password }
    });
  const registered = await app.inject({
    method: 'POST',
    url: '/api/v1/auth/register',
    headers: { 'user-agent': desktop },
    payload: { email, password }
  });
  expect(registered.statusCode, registered.body).toBe(201);
  const first = cookies(registered);
  const list = async (cookie = first) => {
    const response = await app.inject({ url: '/api/v1/account/devices', headers: { cookie } });
    expect(response.statusCode, response.body).toBe(200);
    return response.json().data as import('@keeco/identity').LoginDeviceView[];
  };
  const change = (id: string, action: string, cookie = first) =>
    app.inject({
      method: 'POST',
      url: `/api/v1/account/devices/${id}`,
      headers: { cookie },
      payload: { action }
    });
  return { pool, app, cookieName, first, login, list, change, connect, password };
}

describe('device labels', () => {
  it('distinguishes browsers, phones and tablets without fingerprinting', () => {
    expect(describeLoginDevice(desktop)).toMatchObject({
      platform: 'macOS',
      browser: 'Chrome',
      kind: 'desktop'
    });
    expect(describeLoginDevice(phone)).toMatchObject({
      platform: 'iOS',
      browser: 'Safari',
      kind: 'phone'
    });
    expect(describeLoginDevice('Mozilla/5.0 (Linux; Android 14) Chrome/140')).toMatchObject({
      kind: 'tablet'
    });
  });
});

const describePg = existsSync('.local/test-database.yaml') ? describe : describe.skip;
describePg('isolated device login and concurrent WebSockets', () => {
  it('recognizes the actual browser instead of counting 79 historical sessions as devices', async () => {
    const { pool, app, cookieName, first, login, connect } = await world();
    // Plugin lifecycle reads use the same authenticated session as the device page.
    expect((await app.inject('/api/v1/ui-plugins')).statusCode).toBe(401);
    const pluginState = await app.inject({ url: '/api/v1/ui-plugins', headers: { cookie: first } });
    expect(pluginState.statusCode, pluginState.body).toBe(200);
    const original = (await pool.query('SELECT * FROM identity_account_sessions LIMIT 1')).rows[0];
    const client = await pool.connect();
    let oldToken = '';
    try {
      await client.query('BEGIN');
      await client.query('UPDATE identity_login_devices SET key_hash=NULL,is_primary=false');
      for (let index = 0; index < 78; index++) {
        const id = newEntityId(),
          token = 'acs_' + randomBytes(32).toString('base64url');
        if (index === 0) oldToken = token;
        await client.query(
          `INSERT INTO identity_login_devices(id,account_id,user_agent,first_ip,last_ip,is_primary) VALUES($1,$2,$3,'172.18.0.8','172.18.0.8',$4)`,
          [id, original.account_id, desktop, index === 0]
        );
        await client.query(
          `INSERT INTO identity_account_sessions(id,account_id,credential_version,token_hash,expires_at,device_id) VALUES($1,$2,$3,$4,now()+$5::interval,$6)`,
          [
            newEntityId(),
            original.account_id,
            original.credential_version,
            hashSessionToken(token),
            index < 3 ? '1 day' : '-1 day',
            id
          ]
        );
      }
      await client.query('COMMIT');
    } catch (error) {
      await client.query('ROLLBACK');
      throw error;
    } finally {
      client.release();
    }
    const sessionOnly = first.split('; ')[0]!;
    const headers = {
      cookie: sessionOnly,
      'user-agent': desktop,
      'x-forwarded-for': '123.118.217.165'
    };
    const responses = await Promise.all([
      app.inject({ url: '/api/v1/account/devices', headers }),
      app.inject({ url: '/api/v1/account/devices', headers })
    ]);
    for (const response of responses) {
      expect(response.statusCode, response.body).toBe(200);
      expect(response.json().data).toHaveLength(1);
      expect(response.json().data[0]).toMatchObject({
        id: original.device_id,
        current: true,
        primary: true,
        lastIp: '123.118.217.165'
      });
      expect(response.json().legacySessions).toBe(3);
    }
    const claimed = responses.find((response) => response.headers['set-cookie'])!;
    const browserCookie = sessionOnly + '; ' + cookies(claimed);
    const reLogin = await login(browserCookie);
    expect(reLogin.statusCode, reLogin.body).toBe(200);
    const list = await app.inject({
      url: '/api/v1/account/devices',
      headers: { cookie: browserCookie }
    });
    expect(list.json().data).toHaveLength(1);
    expect(list.json().data[0].id).toBe(original.device_id);
    // No forwarded address from a trusted proxy is shown as an end-user IP.
    expect(list.json().data[0].lastIp).toBeNull();
    const oldSocket = await connect(`${cookieName}=${oldToken}`);
    const closed = once(oldSocket, 'close');
    expect(
      (
        await app.inject({
          method: 'POST',
          url: '/api/v1/account/devices/revoke-legacy',
          headers: { cookie: browserCookie }
        })
      ).statusCode
    ).toBe(200);
    await closed;
    expect(
      (
        await app.inject({ url: '/api/v1/account/devices', headers: { cookie: browserCookie } })
      ).json().legacySessions
    ).toBe(0);
    expect(await new LoginDeviceService(pool).session(oldToken)).toBeNull();
    expect((await pool.query('SELECT count(*) FROM identity_login_devices')).rows[0].count).toBe(
      '79'
    );
  }, 60_000);
  it('migrates historical sessions without changing credentials or session identity', async () => {
    const config = await loadConfig('.local/test-database.yaml');
    if (!config.database) throw Error('Independent test database required');
    const schema = 'device_migration_' + randomBytes(8).toString('hex');
    const pool = createPool({ ...config.database, schema }, () => {});
    cleanup.push(async () => {
      try {
        await dropTestSchema(pool, schema);
      } finally {
        await pool.end();
      }
    });
    await migrate(pool, resolve('migrations'), schema, { throughVersion: '0241' });
    const tenantId = newEntityId(),
      userId = newEntityId();
    await pool.query(
      "INSERT INTO identity_tenants(id,name,kind) VALUES($1,'Historical team','organization')",
      [tenantId]
    );
    // A pre-0242 password user, in the shape that schema stores it.
    const historicalAccount = newEntityId();
    // The 0079 provisioning trigger would create its own account for the user.
    await pool.query('ALTER TABLE identity_users DISABLE TRIGGER provision_identity_account');
    await pool.query(
      `INSERT INTO identity_users(id,tenant_id,email,display_name,status,roles,password_hash,password_change_required,created_at,updated_at)
       VALUES($1,$2,'historical@example.test','Historical','active','["member"]','unusable:historical-test',false,now(),now())`,
      [userId, tenantId]
    );
    await pool.query('ALTER TABLE identity_users ENABLE TRIGGER provision_identity_account');
    await pool.query(
      "INSERT INTO identity_accounts(id,authentication_mode,owner_user_id) VALUES($1,'account',$2)",
      [historicalAccount, userId]
    );
    await pool.query(
      'INSERT INTO identity_account_memberships(user_id,account_id,tenant_id) VALUES($1,$2,$3)',
      [userId, historicalAccount, tenantId]
    );
    const accountId = (
      await pool.query('SELECT account_id FROM identity_account_memberships WHERE user_id=$1', [
        userId
      ])
    ).rows[0].account_id;
    const legacyId = newEntityId(),
      independentId = newEntityId();
    await pool.query(
      `INSERT INTO identity_sessions(id,user_id,tenant_id,token_hash,remember_me,created_at,expires_at,ip,user_agent)
      VALUES($1,$2,$3,'old-session-digest',false,now(),now()+interval '1 day','192.0.2.1',$4)`,
      [legacyId, userId, tenantId, desktop]
    );
    await pool.query(
      "INSERT INTO identity_account_credentials(account_id,email,display_name,password_hash) VALUES($1,'historical@example.test','Historical','unusable:historical-test') ON CONFLICT (account_id) DO NOTHING",
      [accountId]
    );
    await pool.query(
      `INSERT INTO identity_account_sessions(id,account_id,credential_version,token_hash,expires_at) VALUES($1,$2,1,'independent-session-digest',now()+interval '1 day')`,
      [independentId, accountId]
    );
    expect(await migrate(pool, resolve('migrations'), schema, { throughVersion: '0242' })).toEqual([
      '0242_login_devices.sql'
    ]);
    const devices = (
      await pool.query('SELECT * FROM identity_login_devices WHERE account_id=$1', [accountId])
    ).rows;
    expect(devices).toHaveLength(2);
    expect(devices.filter((d) => d.is_primary)).toHaveLength(1);
    const old = (await pool.query('SELECT * FROM identity_sessions WHERE id=$1', [legacyId]))
      .rows[0];
    expect(old.token_hash).toBe('old-session-digest');
    expect(old.device_id).toBeTruthy();
    expect(
      (
        await pool.query('SELECT device_id FROM identity_account_sessions WHERE id=$1', [
          independentId
        ])
      ).rows[0].device_id
    ).toBeTruthy();
    expect(
      (await pool.query('SELECT password_hash FROM identity_users WHERE id=$1', [userId])).rows[0]
        .password_hash
    ).toBe('unusable:historical-test');
  }, 30_000);

  it('keeps multi-device sessions online, atomically changes primary, revokes all blocked sockets and rejects re-login', async () => {
    const { pool, app, cookieName, first, login, list, change, connect, password } = await world();
    expect(first).toContain(`${cookieName}_device=`);
    let devices = await list();
    expect(devices).toHaveLength(1);
    const a = devices[0]!;
    expect(a).toMatchObject({ primary: true, current: true, blocked: false, online: false });
    const repeated = await login(first);
    expect(repeated.statusCode, repeated.body).toBe(200);
    expect(await list()).toHaveLength(1);
    const secondLogin = await login('', phone);
    expect(secondLogin.statusCode, secondLogin.body).toBe(200);
    const second = cookies(secondLogin);
    devices = await list();
    const b = devices.find((d) => d.id !== a.id)!;
    expect(b).toMatchObject({
      primary: false,
      current: false,
      platform: 'iOS',
      lastIp: '198.51.100.30'
    });
    const proxyLogin = await app.inject({
      method: 'POST',
      url: '/api/v1/auth/login',
      remoteAddress: '127.0.0.1',
      headers: { cookie: second, 'user-agent': phone, 'x-forwarded-for': '203.0.113.99' },
      payload: { email: 'devices@example.test', password }
    });
    expect(proxyLogin.statusCode).toBe(200);
    expect((await list()).find((device) => device.id === b.id)?.lastIp).toBe('203.0.113.99');
    const wsA = await connect(first),
      wsB = await connect(second),
      wsBTab = await connect(second);
    await expect.poll(async () => (await list()).filter((d) => d.online).length).toBe(2);
    wsBTab.close();
    await once(wsBTab, 'close');
    expect((await list()).find((d) => d.id === b.id)?.online).toBe(true);
    const pongA = once(wsA, 'pong'),
      pongB = once(wsB, 'pong');
    wsA.ping();
    wsB.ping();
    await Promise.all([pongA, pongB]);
    expect((await change(a.id, 'block')).statusCode).toBe(409);
    const concurrent = await Promise.all([change(a.id, 'primary'), change(b.id, 'primary')]);
    expect(concurrent.map((r) => r.statusCode)).toEqual([200, 200]);
    expect((await list()).filter((d) => d.primary)).toHaveLength(1);
    expect((await change(a.id, 'primary')).statusCode).toBe(200);
    // Database-level invariant also rejects removing the sole primary.
    await expect(
      pool.query('UPDATE identity_login_devices SET is_primary=false WHERE id=$1', [a.id])
    ).rejects.toThrow('requires one primary');
    const closed = once(wsB, 'close');
    expect((await change(b.id, 'block')).statusCode).toBe(200);
    await closed;
    expect(wsA.readyState).toBe(WebSocket.OPEN);
    expect((await app.inject({ url: '/api/v1/me', headers: { cookie: second } })).statusCode).toBe(
      401
    );
    expect(
      (await app.inject({ url: '/api/v1/account/devices', headers: { cookie: second } })).statusCode
    ).toBe(401);
    const denied = await login(second, phone);
    expect(denied.statusCode, denied.body).toBe(403);
    expect(denied.json().code).toBe('DEVICE_BLOCKED');
    expect(denied.headers['set-cookie']).toBeUndefined();
    expect((await list()).find((d) => d.id === b.id)).toMatchObject({
      blocked: true,
      online: false
    });
    expect((await change(b.id, 'primary')).statusCode).toBe(403);
    expect((await change(b.id, 'allow')).statusCode).toBe(200);
    expect(
      (await app.inject({ url: '/api/v1/account/devices', headers: { cookie: second } })).statusCode
    ).toBe(401);
    const recovered = await login(second, phone);
    expect(recovered.statusCode, recovered.body).toBe(200);
    expect(await list()).toHaveLength(2);
    // Account isolation cannot be bypassed by tenant/query/body claims.
    const stranger = await app.inject({
      method: 'POST',
      url: '/api/v1/auth/register',
      payload: { email: 'stranger@example.test', password }
    });
    expect(stranger.statusCode, stranger.body).toBe(201);
    expect((await change(a.id, 'block', cookies(stranger))).statusCode).toBe(404);
    expect(await list(cookies(stranger))).toHaveLength(1);
    // Logout retains device recognition. Re-login reuses the authoritative ID.
    const loggedOut = await app.inject({
      method: 'POST',
      url: '/api/v1/auth/logout',
      headers: { cookie: cookies(recovered) }
    });
    expect(loggedOut.statusCode).toBeLessThan(300);
    expect(String(loggedOut.headers['set-cookie'])).not.toContain(`${cookieName}_device=;`);
    expect((await login(second, phone)).statusCode).toBe(200);
    expect(await list()).toHaveLength(2);
    wsA.close();
    await once(wsA, 'close');
    await expect.poll(async () => (await list()).find((d) => d.id === a.id)?.online).toBe(false);
    // Expired leases after an unclean process exit must not appear online.
    await pool.query(
      "INSERT INTO identity_device_connections VALUES($1,$2,now()-interval '1 second')",
      [newEntityId(), a.id]
    );
    expect((await list()).find((d) => d.id === a.id)?.online).toBe(false);
    expect(
      (await pool.query('SELECT id FROM identity_login_devices WHERE NOT keeco_is_uuid_v7(id)'))
        .rowCount
    ).toBe(0);
  }, 90_000);

  it('enforces the same device policy for managed/OAuth sessions', async () => {
    const { pool, app, password, connect } = await world();
    const store = new SqlIdentityStore(postgresEngine(pool, { detached: true }));
    const tenantId = configSchema.parse({}).runtime.tenantId,
      userId = newEntityId();
    await store.createUser({
      id: userId,
      tenantId,
      email: 'managed-device@example.test',
      displayName: 'Managed',
      roles: ['member'],
      passwordHash: await hashPassword(password)
    });
    const log = () =>
      app.inject({
        method: 'POST',
        url: '/api/v1/auth/login',
        headers: { 'user-agent': desktop },
        payload: { email: 'managed-device@example.test', password }
      });
    const a = await log(),
      b = await log();
    expect(a.statusCode, a.body).toBe(200);
    expect(b.statusCode, b.body).toBe(200);
    const aCookie = cookies(a),
      bCookie = cookies(b);
    const rows = (
      await app.inject({ url: '/api/v1/account/devices', headers: { cookie: aCookie } })
    ).json().data;
    expect(rows).toHaveLength(2);
    const ws = await connect(bCookie);
    const closed = once(ws, 'close');
    const blocked = await app.inject({
      method: 'POST',
      url: `/api/v1/account/devices/${rows.find((d: { primary: boolean }) => !d.primary).id}`,
      headers: { cookie: aCookie },
      payload: { action: 'block' }
    });
    expect(blocked.statusCode, blocked.body).toBe(200);
    await closed;
    // A verified OAuth subject still passes through the account device policy.
    const key = bCookie
      .split('; ')
      .find((v) => v.includes('_device='))!
      .split('=')[1]!;
    const accounts = new AccountIdentityService(pool, {
      sessionTtlMs: 60_000,
      rememberMeTtlMs: 60_000,
      throttle: new LoginThrottle({ maxAttempts: 5, lockoutMs: 60_000 })
    });
    try {
      await expect(
        accounts.authenticateFeishu(
          {
            clientId: 'device-policy-app',
            openId: 'verified-device-subject',
            externalOrg: 'device-policy-org',
            email: 'managed-device@example.test',
            displayName: 'Managed'
          },
          { ip: '192.0.2.1', userAgent: desktop, deviceKey: key },
          { kind: 'login', autoLinkEmail: true }
        )
      ).rejects.toMatchObject({ code: 'DEVICE_BLOCKED' });
    } finally {
      accounts.close();
      await accounts.drain();
    }
    const service = new LoginDeviceService(pool);
    const token = bCookie.split('; ')[0]!.split('=')[1]!;
    expect(await service.session(token)).toBeNull();
  }, 90_000);
});
