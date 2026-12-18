import Fastify from 'fastify';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { AccountManagementAuthority, createAccountManagementSessions } from '@keeco/identity';
import { newEntityId } from '@keeco/ids';
import { expect, it, vi } from 'vitest';
import { managementPlugins } from '../apps/api/src/management-plugins.js';
import {
  cloudOperationProfile,
  registerManagementCredentials
} from '../apps/api/src/management-credentials.js';
import { openRuntimePluginControls } from '../apps/api/src/runtime-plugin-management.js';
import { openSqliteTenantStore } from '../apps/api/src/storage/tenant-store.js';
import { consoleFixture } from './helpers/console-plugins.js';
import { openIdentityDirectory } from './helpers/identity-directory.js';

async function consoleWorld(tenantId: string, roles: string[]) {
  const directory = await openIdentityDirectory({ resourcePermissions: true });
  const { engine, db } = directory;
  const root = await mkdtemp(join(tmpdir(), 'keeco-console-'));
  const app = Fastify();
  const close = async () => {
    await app.close();
    await directory.close();
    await rm(root, { recursive: true, force: true });
  };
  try {
    const fixture = await consoleFixture(root);
    await openSqliteTenantStore(db, async () => new Map());
    await openRuntimePluginControls({ sqlite: db }, 'isolated-console');
    await engine.query(`CREATE TABLE identity_management_sessions (
      id TEXT PRIMARY KEY,account_id TEXT,source_session_id TEXT,user_id TEXT,tenant_id TEXT,
      token_hash TEXT UNIQUE,expires_at TEXT,credential_version INTEGER,created_at TEXT,revoked_at TEXT)`);
    if (!tenantId) await db.query('PRAGMA foreign_keys=OFF');
    const userId = newEntityId();
    await directory.seedUser({ id: userId, tenantId, roles });
    const accountId = String(
      (
        await engine.query('SELECT account_id FROM identity_account_memberships WHERE user_id=?', [
          userId
        ])
      ).rows[0]!['account_id']
    );
    const authentication = {
      kind: 'account-session' as const,
      accountId,
      sessionId: newEntityId()
    };
    const now = new Date().toISOString();
    const session = { expiresAt: new Date(Date.now() + 3_600_000).toISOString() };
    const device = newEntityId();
    await engine.query(
      `INSERT INTO identity_login_devices(id,account_id,first_login_at,last_login_at,last_seen_at)
      VALUES(?,?,?,?,?)`,
      [device, accountId, now, now, now]
    );
    await engine.query(
      `INSERT INTO identity_account_sessions(id,account_id,credential_version,token_hash,expires_at,device_id,created_at)
      VALUES(?,?,1,?,?,?,?)`,
      [authentication.sessionId, accountId, newEntityId(), session.expiresAt, device, now]
    );
    const plugins = managementPlugins(engine, fixture.config);
    const service = createAccountManagementSessions(engine, directory.directory, plugins.consoles);
    registerManagementCredentials(app, {
      resolvePrincipal: async (request) =>
        request.headers.cookie?.startsWith('test=account') ? { authentication, session } : null,
      applyScope: async () => true,
      service,
      releases: plugins.releases,
      cookie: { name: 'test', secure: false }
    });
    const endpoint = '/api/v1/auth/management-session';
    const headers = (cookie = '') => ({
      origin: 'http://localhost',
      cookie: 'test=account; ' + cookie
    });
    const status = async (cookie = '') =>
      (await app.inject({ url: endpoint, headers: headers(cookie) })).json();
    const issue = async (installer = false, id = tenantId) => {
      const response = await app.inject({
        method: 'POST',
        url: endpoint,
        headers: headers(),
        payload: { tenantId: id, ...(installer && { purpose: 'console-installation' }) }
      });
      return {
        status: response.statusCode,
        body: response.json(),
        cookie: String(response.headers['set-cookie']).split(';')[0]!
      };
    };
    const change = (cookie: string, expectedRevision: number, digest?: string, id = tenantId) =>
      app.inject({
        method: 'POST',
        url: endpoint + (id ? '/tenant-console' : '/platform-console'),
        headers: headers(cookie),
        payload: { tenantId: id, installed: !!digest, expectedRevision, ...(digest && { digest }) }
      });
    const asset = (url: string) => app.inject({ url, headers: headers() });
    return {
      ...fixture,
      app,
      accountId,
      userId,
      engine,
      directory,
      authentication,
      service,
      releases: plugins.releases,
      status,
      issue,
      change,
      asset,
      close
    };
  } catch (error) {
    await close();
    throw error;
  }
}

it('rechecks live membership, personal ownership and the installer role in the transaction', async () => {
  const tenantId = newEntityId();
  const w = await consoleWorld(tenantId, ['tenant_admin']);
  try {
    const { directory, engine, userId, accountId } = w;
    const authority = new AccountManagementAuthority(engine, directory.directory);
    const plugin = (await managementPlugins(engine, w.config).consoles()).find(
      (p) => p.catalog.key === 'tenant-console'
    )!;
    const check = (
      accountId: string,
      kind: 'organization' | 'personal' | 'team' = 'organization'
    ) =>
      engine.transact(async (tx) => {
        const grant = await authority.holdGrant(
          tx,
          { ...w.authentication, accountId },
          { tenantId, userId, roles: ['tenant_admin'], kind, name: 'Design' }
        );
        return !!grant && plugin.installer?.canManage(grant, accountId);
      });
    expect(await check(accountId)).toBe(true);
    expect(await check(newEntityId())).toBe(false);
    await directory.defineTenant(tenantId, { kind: 'personal' });
    expect(await check(accountId, 'personal')).toBe(true);
    expect((await w.status()).consoleInstallations).toMatchObject([{ kind: 'personal' }]);
    const personal = await w.issue(true);
    expect(personal.status).toBe(200);
    expect((await w.change(personal.cookie, 0, w.tenant.digest)).statusCode).toBe(200);
    const active = await w.issue();
    expect(active.body.active).toMatchObject({ tenantId, kind: 'personal' });
    await engine.query('UPDATE identity_accounts SET owner_user_id=NULL WHERE id=?', [accountId]);
    expect((await w.status(active.cookie)).active).toBeNull();
    expect(await check(accountId, 'personal')).toBe(false);
    expect((await w.issue(true)).status).toBe(403);
    await directory.defineTenant(tenantId, { kind: 'team' });
    expect(await check(accountId, 'team')).toBe(true);
    expect((await w.status()).consoleInstallations).toMatchObject([{ kind: 'team' }]);
    const installer = await w.issue(true);
    await engine.query('DELETE FROM identity_user_roles WHERE user_id=?', [userId]);
    const role = newEntityId();
    const now = new Date().toISOString();
    await engine.query(
      "INSERT INTO identity_tenant_roles(id,tenant_id,name,permission_template,created_at) VALUES(?,?,'Imported','tenant_admin',?)",
      [role, tenantId, now]
    );
    await engine.query(
      'INSERT INTO identity_tenant_role_assignments(tenant_id,user_id,role_id,created_at) VALUES(?,?,?,?)',
      [tenantId, userId, role, now]
    );
    expect((await directory.directory.effectiveAccess(tenantId, userId)).roles).toContain(
      'tenant_admin'
    );
    expect(await check(accountId, 'team')).toBe(false);
    expect((await w.change(installer.cookie, 1)).statusCode).toBe(403);
    const hidden = await w.status();
    expect(hidden.consolePlugins).toHaveLength(2);
    expect(hidden.consoleInstallations).toEqual([]);
    expect(hidden.scopes).toEqual([]);
  } finally {
    await w.close();
  }
});

it('matches a model service connection count only to the verified enterprise management scope', async () => {
  const tenantId = newEntityId();
  const w = await consoleWorld(tenantId, ['tenant_admin']);
  try {
    const path = '/api/v1/model-services/connections';
    const url = path + '?enterpriseId=' + tenantId;
    w.app.get(path, () => ({ profile: cloudOperationProfile() }));
    w.app.post(path, () => ({ profile: cloudOperationProfile() }));
    const ticket = await w.issue(true);
    expect((await w.change(ticket.cookie, 0, w.tenant.digest)).statusCode).toBe(200);
    const credential = await w.issue();
    const headers = {
      cookie: 'test=account; ' + credential.cookie,
      'x-keeco-credential-audience': 'management'
    };
    expect((await w.app.inject({ url, headers })).json()).toEqual({ profile: 'web' });
    expect((await w.app.inject({ url, headers: { cookie: headers.cookie } })).statusCode).toBe(403);
    const other = await w.app.inject({ url: path + '?enterpriseId=' + newEntityId(), headers });
    expect(other.statusCode).toBe(403);
    expect(other.json().error.code).toBe('management_scope_mismatch');
    expect((await w.app.inject({ url: path, headers })).json()).toEqual({ profile: 'use-only' });
    expect((await w.app.inject({ method: 'POST', url, headers })).json()).toEqual({
      profile: 'use-only'
    });
  } finally {
    await w.close();
  }
});

it('binds management credentials, references and scripts to the installed signed tenant generation', async () => {
  const w = await consoleWorld(newEntityId(), ['tenant_admin']);
  try {
    const before = await w.status();
    expect(before.scopes).toEqual([]);
    expect(before.consolePlugins).toMatchObject([
      {
        key: 'platform-console',
        origin: 'community',
        section: 'apps',
        platformState: 'not-installed'
      },
      {
        key: 'tenant-console',
        origin: 'community',
        section: 'apps',
        platformState: 'not-installed'
      }
    ]);
    expect(before.consoleInstallations).toMatchObject([
      { kind: 'organization', installed: false, revision: 0 }
    ]);
    expect((await w.issue()).status).toBe(403);
    const install = await w.issue(true);
    expect(install.status).toBe(200);
    expect((await w.change(install.cookie, 0, w.platform.digest, '')).statusCode).toBe(403);
    expect((await w.change(install.cookie, 0, w.platform.digest)).statusCode).toBe(409);
    const installed = await w.change(install.cookie, 0, w.tenant.digest);
    expect(installed.statusCode, installed.body).toBe(200);
    const open = await w.issue();
    expect(open.status, JSON.stringify(open.body)).toBe(200);
    const client = open.body.active.clientModule;
    expect(client.version).toBe('1.0.0');
    const status = await w.status(open.cookie);
    expect(status.active.clientModule).toEqual(client);
    expect(status.scopes[0].menu).toEqual(w.tenant.menu);
    expect(status.scopes[0].clientModule).toBeUndefined();
    const url = client.assets[0].url;
    expect((await w.app.inject({ url })).statusCode).toBe(401);
    expect((await w.asset(url)).body).toBe(w.tenant.script.toString());
    const ref = status.active.credentialReference;
    expect(await w.service.resolveReference(ref, w.authentication)).toBeTruthy();
    const next = await w.publish('tenant-console', '2.0.0');
    const available = await w.status(open.cookie);
    expect(available.active.clientModule).toEqual(client);
    expect(available.consoleInstallations[0]).toMatchObject({
      version: '1.0.0',
      upgradeAvailable: true
    });
    const upgrade = await w.issue(true);
    expect((await w.change(upgrade.cookie, 0, next.digest)).statusCode).toBe(409);
    expect((await w.change(upgrade.cookie, 1, next.digest)).statusCode).toBe(200);
    expect((await w.status(open.cookie)).active).toBeNull();
    expect(await w.service.resolveReference(ref, w.authentication)).toBeNull();
    expect((await w.asset(url)).statusCode).toBe(404);
    const upgraded = await w.issue();
    expect(upgraded.body.active.clientModule.version).toBe('2.0.0');
    expect((await w.change((await w.issue(true)).cookie, 2)).statusCode).toBe(200);
    expect((await w.status()).scopes).toEqual([]);
    expect((await w.change((await w.issue(true)).cookie, 3, next.digest)).statusCode).toBe(200);
    expect((await w.status(upgraded.cookie)).active).toBeNull();
    expect((await w.asset(upgraded.body.active.clientModule.assets[0].url)).statusCode).toBe(404);
  } finally {
    await w.close();
  }
});

it('reserves platform installation to configured account IDs with live system_admin', async () => {
  const w = await consoleWorld('', ['system_admin']);
  try {
    w.config.operators.push(w.userId);
    expect((await w.issue(true)).status).toBe(403);
    expect((await w.status()).consoleInstallations).toEqual([]);
    w.config.operators.push(w.accountId);
    expect((await w.status()).consoleInstallations[0]).not.toHaveProperty('kind');
    const installer = await w.issue(true);
    expect(installer.status).toBe(200);
    const result = await w.change(installer.cookie, 0, w.platform.digest);
    expect(result.statusCode, result.body).toBe(200);
    w.config.operators.length = 0;
    expect((await w.issue(true)).status).toBe(403);
    const active = await w.issue();
    expect(active.body.active.clientModule.moduleId).toBe(w.platform.moduleId);
    w.config.operators.push(w.accountId);
    await w.engine.query('DELETE FROM identity_user_roles WHERE user_id=?', [w.userId]);
    expect((await w.issue(true)).status).toBe(403);
    expect((await w.status(active.cookie)).active).toBeNull();
    expect((await w.asset(active.body.active.clientModule.assets[0].url)).statusCode).toBe(404);
  } finally {
    await w.close();
  }
});

it('serializes competing installs and confines each change to its own organization', async () => {
  const first = newEntityId(),
    second = newEntityId();
  const w = await consoleWorld(first, ['tenant_admin']);
  try {
    const user = newEntityId();
    const now = new Date().toISOString();
    await w.directory.defineTenant(second, { kind: 'organization' });
    await w.engine.query(
      "INSERT INTO identity_users(id,tenant_id,email,display_name,created_at,updated_at) VALUES(?,?,'other@example.test','Other',?,?)",
      [user, second, now, now]
    );
    await w.engine.query(
      "INSERT INTO identity_user_roles(user_id,role_id) SELECT ?,id FROM identity_roles WHERE code='tenant_admin'",
      [user]
    );
    await w.engine.query(
      'INSERT INTO identity_account_memberships(id,user_id,account_id,tenant_id,created_at) VALUES(?,?,?,?,?)',
      [newEntityId(), user, w.accountId, second, now]
    );
    const one = await w.issue(true);
    const two = await w.issue(true);
    const separate = await w.issue(true, second);
    expect((await w.change(one.cookie, 0, w.tenant.digest, second)).statusCode).toBe(403);
    const responses = await Promise.all(
      [one, two].map(({ cookie }) => w.change(cookie, 0, w.tenant.digest))
    );
    expect(responses.filter(({ statusCode }) => statusCode === 200)).toHaveLength(1);
    expect((await w.status()).scopes).toMatchObject([{ tenantId: first }]);
    expect((await w.change(separate.cookie, 0, w.tenant.digest, second)).statusCode).toBe(200);
    const reads = vi.spyOn(w.releases, 'get');
    const lists = vi.spyOn(w.releases, 'list');
    expect((await w.status()).scopes).toHaveLength(2);
    expect(reads).not.toHaveBeenCalled();
    expect(lists.mock.calls.length).toBeLessThanOrEqual(2);
    reads.mockRestore();
    lists.mockRestore();
    const retained = await w.issue(false, second);
    expect((await w.change((await w.issue(true)).cookie, 1)).statusCode).toBe(200);
    const status = await w.status(retained.cookie);
    expect(status.active.tenantId).toBe(second);
    expect(status.scopes).toMatchObject([{ tenantId: second }]);
    const events = await w.engine.query('SELECT account_id FROM runtime_plugin_control_events');
    expect(events.rows).toEqual(Array(3).fill({ account_id: w.accountId }));
  } finally {
    await w.close();
  }
});

it('keeps recovery controls after removal, signature failure and loss of the publishing key', async () => {
  const tenantId = newEntityId();
  const w = await consoleWorld(tenantId, ['tenant_admin']);
  try {
    const install = async () => (await w.issue(true)).cookie;
    expect((await w.change(await install(), 0, w.tenant.digest)).statusCode).toBe(200);
    const session = await w.issue();
    const asset = session.body.active.clientModule.assets[0].url;
    const path = join(
      w.config.directory,
      w.tenant.key,
      w.tenant.version,
      w.tenant.digest.slice(7) + '.keeco-console'
    );
    const bytes = await readFile(path);
    await writeFile(path, Buffer.concat([bytes, Buffer.from('!')]));
    const broken = await w.status(session.cookie);
    expect(broken).toMatchObject({
      active: null,
      scopes: [],
      consoleInstallations: [
        {
          tenantId,
          kind: 'organization',
          revision: 1,
          installed: true,
          version: w.tenant.version,
          digest: w.tenant.digest,
          unavailable: true,
          upgradeAvailable: false
        }
      ]
    });
    expect(broken.consolePlugins.map((p: { key: string }) => p.key)).toEqual(['platform-console']);
    expect((await w.issue()).status).toBe(403);
    expect((await w.asset(asset)).statusCode).toBe(404);
    await writeFile(path, bytes);
    const repaired = await w.status();
    expect(repaired.scopes).toHaveLength(1);
    expect(repaired.consoleInstallations[0]).not.toHaveProperty('unavailable');
    await rm(path);
    const next = await w.publish('tenant-console', '2.0.0');
    expect((await w.status()).consoleInstallations[0]).toMatchObject({
      unavailable: true,
      upgradeAvailable: true
    });
    expect((await w.change(await install(), 1, next.digest)).statusCode).toBe(200);
    expect((await w.issue()).body.active.clientModule.version).toBe('2.0.0');
    await rm(w.config.publicKey);
    const missing = await w.status();
    expect(missing.consolePlugins).toEqual([]);
    expect(missing.scopes).toEqual([]);
    expect(missing.consoleInstallations[0]).toMatchObject({
      unavailable: true,
      upgradeAvailable: false,
      installed: true
    });
    expect((await w.change(await install(), 2, next.digest)).statusCode).toBe(409);
    expect((await w.change(await install(), 2)).statusCode).toBe(200);
    expect((await w.status()).consoleInstallations).toEqual([]);
    expect((await w.issue(true)).status).toBe(403);
  } finally {
    await w.close();
  }
});
