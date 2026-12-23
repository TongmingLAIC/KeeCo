import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it, vi } from 'vitest';
import Fastify from 'fastify';
import { registerCapabilityPermissionRoutes } from '../apps/api/src/capability-permissions.js';
import { SqliteDatabase } from '@keeco/storage';
import { SqliteRunStore } from '@keeco/agent-runtime';
import {
  CapabilityPermissions,
  SqliteCapabilityPermissionStorage,
  permissionDigest,
  SYSTEM_PERMISSION_KEY
} from '@keeco/execution-plane';
import { ensureTestLocalOwner } from './helpers/local-owner.js';

async function world() {
  const root = await mkdtemp(join(tmpdir(), 'keeco-grant-authority-'));
  const db = await SqliteDatabase.open(join(root, 'data.sqlite'));
  const close = async () => {
    await db.close();
    await rm(root, { recursive: true, force: true });
  };
  try {
    const owner = await ensureTestLocalOwner(db);
    const runs = await SqliteRunStore.open(db);
    const storage = await SqliteCapabilityPermissionStorage.open(db, runs);
    const catalog = ['files.read', 'computer.open', 'external.codex.run'].map((id) => ({
      id,
      capability: id,
      title: id,
      domain: '文件',
      registered: true,
      sideEffect: 'none' as const,
      schema: { type: 'object' }
    }));
    const permissions = new CapabilityPermissions(storage, () => catalog);
    return {
      root,
      db,
      owner,
      storage,
      permissions,
      catalog,
      close
    };
  } catch (error) {
    await close();
    throw error;
  }
}

it('checks the resource grantor in the same SQLite transaction as the setting and event writes', async () => {
  const w = await world();
  try {
    const transaction = w.db.transaction.bind(w.db);
    const injection = vi.spyOn(w.db, 'transaction').mockImplementationOnce(async (statements) => {
      await w.db.query("UPDATE identity_users SET status='disabled' WHERE id=?", [w.owner.userId]);
      return transaction(statements);
    });
    await expect(
      w.permissions.setResourceAccess(w.owner.userId, 'external.codex.run', true, 0)
    ).rejects.toThrow();
    expect(injection).toHaveBeenCalled();
    expect((await w.db.query('SELECT id FROM account_capability_setting_events')).rows).toEqual([]);
    expect((await w.db.query('SELECT * FROM account_capability_settings')).rows).toEqual([]);
  } finally {
    await w.close();
  }
});

it('checks the current provider switch for child operations without granting a separate switch', async () => {
  const w = await world();
  try {
    const { userId } = w.owner;
    const capability = 'external.codex.status';
    const operation = { ...w.catalog[0]!, id: capability, capability };
    w.catalog.push(operation);
    const allowed = () =>
      w.permissions.allows(userId, {
        capability,
        title: operation.title,
        executorKey: 'external:codex',
        scope: {
          kind: 'resources',
          contextIds: [userId],
          definitionDigest: permissionDigest(operation.schema)
        },
        scopeLabel: '',
        canRemember: false
      });
    await expect(w.permissions.setResourceAccess(userId, capability, true, 0)).rejects.toThrow(
      'resource_access_setting_invalid'
    );
    expect(await allowed()).toBe(false);
    await w.permissions.setResourceAccess(userId, 'external.codex.run', true, 0);
    expect(await allowed()).toBe(true);
    await w.permissions.setResourceAccess(userId, 'external.codex.run', false, 1);
    expect(await allowed()).toBe(false);
  } finally {
    await w.close();
  }
});

it('keeps resource switch writes and events atomic and versioned after reopening', async () => {
  const w = await world();
  let reopened: SqliteDatabase | undefined;
  try {
    await w.db.query(
      "CREATE TRIGGER fail_resource_setting_event BEFORE INSERT ON account_capability_setting_events BEGIN SELECT RAISE(ABORT,'injected_event_failure'); END"
    );
    await expect(
      w.permissions.setResourceAccess(w.owner.userId, 'external.codex.run', true, 0)
    ).rejects.toThrow('injected_event_failure');
    expect((await w.db.query('SELECT * FROM account_capability_settings')).rows).toEqual([]);
    await w.db.query('DROP TRIGGER fail_resource_setting_event');
    const changes = await Promise.allSettled([
      w.permissions.setResourceAccess(w.owner.userId, 'external.codex.run', true, 0),
      w.permissions.setResourceAccess(w.owner.userId, 'external.codex.run', true, 0)
    ]);
    expect(changes.map((change) => change.status).sort()).toEqual(['fulfilled', 'rejected']);
    await w.db.close();
    reopened = await SqliteDatabase.open(join(w.root, 'data.sqlite'));
    const runs = await SqliteRunStore.open(reopened);
    const permissions = new CapabilityPermissions(
      await SqliteCapabilityPermissionStorage.open(reopened, runs),
      () => w.catalog
    );
    expect(
      await permissions.resourceAccessSetting(w.owner.userId, 'external.codex.run')
    ).toMatchObject({
      enabled: true,
      settingsRevision: 1,
      authorizationScope: { contextIds: [w.owner.userId] }
    });
    await expect(
      permissions.setResourceAccess(w.owner.userId, 'external.codex.run', false, 1)
    ).resolves.toEqual({ enabled: false, revision: 2 });
    expect(
      (
        await reopened.query(
          'SELECT mode,revision FROM account_capability_setting_events ORDER BY revision'
        )
      ).rows
    ).toEqual([
      { mode: 'allow', revision: 1 },
      { mode: 'deny', revision: 2 }
    ]);
  } finally {
    await reopened?.close();
    await w.close();
  }
});

it('isolates current resource switches and audit views from archived allows and denies', async () => {
  const w = await world();
  try {
    for (const [executor, capability, mode] of [
      [SYSTEM_PERMISSION_KEY, 'files.read', 'deny'],
      ['external:codex', 'external.codex.run', 'allow'],
      ['builtin:assistant', 'computer.open', 'deny']
    ]) {
      const definition = w.catalog.find((entry) => entry.id === capability)!;
      await w.db.query(
        'INSERT INTO account_capability_settings(owner_id,executor_key,capability,enabled,revision,mode,authorization_scope,updated_at) VALUES (?,?,?,?,5,?,?,?)',
        [
          w.owner.ownerId,
          executor!,
          capability!,
          mode === 'allow' ? 1 : 0,
          mode!,
          JSON.stringify({
            contextIds: [w.owner.userId],
            definitionDigest: permissionDigest(definition.schema)
          }),
          new Date().toISOString()
        ]
      );
    }
    const archived = await w.db.query(
      'SELECT * FROM account_capability_settings ORDER BY executor_key'
    );
    expect(
      await w.permissions.resourceAccessSetting(w.owner.userId, 'external.codex.run')
    ).toMatchObject({
      enabled: false,
      configured: false,
      settingsRevision: 0
    });
    await expect(
      w.permissions.setResourceAccess(w.owner.userId, 'computer.open', true, 0)
    ).resolves.toEqual({ enabled: true, revision: 1 });
    await expect(
      w.permissions.setResourceAccess(w.owner.userId, 'files.read', true, 0)
    ).rejects.toThrow('resource_access_setting_invalid');
    const snapshot = await w.permissions.snapshot(w.owner.userId, SYSTEM_PERMISSION_KEY);
    expect(snapshot.grants).toEqual([]);
    expect(snapshot.capabilities).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          id: 'files.read',
          configured: false,
          mode: 'unset',
          canAuthorize: false
        })
      ])
    );
    expect(
      (
        await w.db.query(
          "SELECT * FROM account_capability_settings WHERE executor_key<>'resource:access' ORDER BY executor_key"
        )
      ).rows
    ).toEqual(archived.rows);
  } finally {
    await w.close();
  }
});

it('authenticates retired writes and leaves existing settings and their history untouched', async () => {
  const w = await world();
  const app = Fastify();
  try {
    app.addHook('onRequest', async (request) => {
      if (request.headers['x-fixture-owner'] === 'current')
        Object.assign(request, { localActor: { userId: w.owner.userId } });
    });
    registerCapabilityPermissionRoutes(app, w.permissions, async () => false);
    for (const url of [
      '/api/v1/account/capability-settings',
      '/api/v1/account/capability-settings/mode',
      '/api/v1/account/capability-settings/batch',
      '/api/v1/account/capability-authorizations',
      '/api/v1/account/capability-authorizations/archived/revoke'
    ]) {
      expect((await app.inject({ url, method: 'POST', payload: {} })).statusCode).toBe(401);
      const response = await app.inject({
        url,
        method: 'POST',
        headers: { 'x-fixture-owner': 'current' },
        payload: { executorKey: 'resource:access', capability: 'external.codex.run', enabled: true }
      });
      expect(response.statusCode, response.body).toBe(410);
      expect(response.json()).toEqual({ error: { code: 'capability_settings_retired' } });
    }
    expect((await w.db.query('SELECT id FROM account_capability_setting_events')).rows).toEqual([]);
    expect((await w.db.query('SELECT * FROM account_capability_settings')).rows).toEqual([]);
  } finally {
    await app.close();
    await w.close();
  }
});
