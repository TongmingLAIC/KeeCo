import { openSqliteInteractionStore } from '@keeco/interaction-runtime';
import { sha256Hex } from '@keeco/contracts/sha256';
import { saveScopedMemorySchema } from '@keeco/contracts';
import { openSqliteAsrStore } from '@keeco/asr';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomBytes, createCipheriv, createDecipheriv } from 'node:crypto';
import Fastify from 'fastify';
import { openSqliteProjects, openSqliteSessionStore } from '@keeco/session';
import { newEntityId } from '@keeco/ids';
import { registerLocalHostAuth, LocalBootstrapProofs } from '../apps/api/src/local-host-auth.js';
import { createLocalHttpApp } from '../apps/api/src/app-core.js';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { SqliteDatabase } from '@keeco/storage';
import {
  openSqliteAccountIdentityStore,
  openSqliteAccountConnections,
  openSqliteHostManagementSessions,
  openSqliteLocalOwnerStore,
  migrateLocalOwnerTables,
  type OutboundCredentialSealer
} from '@keeco/identity';
import { openSqliteCoreMemory } from './helpers/local-stores.js';

describe('local owner authority (isolated SQLite)', () => {
  let directory: string;
  let db: SqliteDatabase;
  let sealer: OutboundCredentialSealer;
  const options = () => ({ sessionTtlMs: 60_000, deviceName: '测试设备', sealer });
  beforeEach(async () => {
    directory = await mkdtemp(join(tmpdir(), 'keeco-owner-'));
    db = await SqliteDatabase.open(join(directory, 'owner.sqlite'));
    const key = randomBytes(32);
    sealer = {
      activeKeyId: async () => 'isolated-test-key',
      seal: async (plain, aad) => {
        const iv = randomBytes(12);
        const cipher = createCipheriv('aes-256-gcm', key, iv);
        if (aad) cipher.setAAD(aad);
        return Buffer.concat([
          iv,
          cipher.update(plain, 'utf8'),
          cipher.final(),
          cipher.getAuthTag()
        ]).toString('base64');
      },
      unseal: async (sealed, aad) => {
        const bytes = Buffer.from(sealed, 'base64');
        const decipher = createDecipheriv('aes-256-gcm', key, bytes.subarray(0, 12));
        if (aad) decipher.setAAD(aad);
        decipher.setAuthTag(bytes.subarray(-16));
        return Buffer.concat([decipher.update(bytes.subarray(12, -16)), decipher.final()]).toString(
          'utf8'
        );
      }
    };
  });
  afterEach(async () => {
    await db.close();
    await rm(directory, { recursive: true, force: true });
  });

  it('persists encrypted speech preferences by owner while retaining real tenant/user scope', async () => {
    const owner = await (await openSqliteLocalOwnerStore(db, options())).ensure();
    const speech = await openSqliteAsrStore(db, sealer);
    const preference = {
      tenantId: owner.tenantId,
      userId: owner.userId,
      mode: 'stream' as const,
      provider: 'openai_compatible' as const,
      config: { token: 'isolated-secret' }
    };
    await speech.upsertPreference(owner.tenantId, owner.userId, preference);
    expect(await speech.getPreference(owner.tenantId, owner.userId)).toEqual(preference);
    expect(
      await (await openSqliteAsrStore(db, sealer)).getPreference(owner.tenantId, owner.userId)
    ).toEqual(preference);
    const saved = (await db.query('SELECT * FROM asr_user_preferences')).rows[0]!;
    expect(saved.account_id).toBe(owner.ownerId);
    expect(JSON.stringify(saved)).not.toContain('isolated-secret');
    await expect(speech.getPreference(owner.tenantId, owner.ownerId)).rejects.toThrow();
    await db.query("UPDATE asr_user_preferences SET provider='tampered'");
    await expect(speech.getPreference(owner.tenantId, owner.userId)).rejects.toThrow('无法解密');
    expect((await db.query('SELECT * FROM identity_accounts')).rows).toEqual([]);
  });

  it('migrates memory scopes and history without changing records or replaying old commands', async () => {
    const legacy = await openSqliteAccountIdentityStore(db, {
      sessionTtlMs: 60_000,
      rememberMeTtlMs: 60_000
    });
    const login = await legacy.localDefault({ ip: null, userAgent: null });
    const accountId = login.login.principal.authentication.accountId;
    await db.migrate('core-memory', 1, [
      {
        sql: 'CREATE TABLE memory_records(id TEXT PRIMARY KEY,scope_kind TEXT NOT NULL,scope_id TEXT NOT NULL,revision INTEGER NOT NULL,facts TEXT NOT NULL,UNIQUE(scope_kind,scope_id))'
      },
      {
        sql: 'CREATE TABLE memory_versions(record_id TEXT NOT NULL REFERENCES memory_records(id),revision INTEGER NOT NULL,data TEXT NOT NULL,command_id TEXT NOT NULL,PRIMARY KEY(record_id,revision))'
      },
      {
        sql: 'CREATE TABLE memory_commands(scope_kind TEXT NOT NULL,scope_id TEXT NOT NULL,command_id TEXT NOT NULL,digest TEXT NOT NULL,record_id TEXT NOT NULL,revision INTEGER NOT NULL,PRIMARY KEY(scope_kind,scope_id,command_id))'.replace(
          'record_id TEXT NOT NULL,revision',
          'record_id TEXT NOT NULL REFERENCES memory_records(id),revision'
        )
      }
    ]);
    const scope = { kind: 'personal' as const, id: accountId };
    const input = saveScopedMemorySchema.parse({
      commandId: 'saved-before-upgrade',
      scope,
      title: '个人记忆',
      body: '原有记忆',
      enabled: true,
      private: true
    });
    const { commandId, ...semantic } = input;
    const id = newEntityId();
    const record = {
      id,
      scope,
      title: input.title,
      body: input.body,
      enabled: true,
      private: true,
      deleted: false,
      revision: 1,
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString()
    };
    await db.transaction([
      {
        sql: 'INSERT INTO memory_records VALUES(?,?,?,?,?)',
        params: [id, 'personal', accountId, 1, JSON.stringify(record)]
      },
      {
        sql: 'INSERT INTO memory_versions VALUES(?,?,?,?)',
        params: [id, 1, JSON.stringify(record), commandId]
      },
      {
        sql: 'INSERT INTO memory_commands VALUES(?,?,?,?,?,?)',
        params: [
          'personal',
          accountId,
          commandId,
          sha256Hex(JSON.stringify([false, semantic])),
          id,
          1
        ]
      }
    ]);
    const owner = await (await openSqliteLocalOwnerStore(db, options())).ensure();
    const nextScope = { ...scope, id: owner.ownerId };
    let permitted = true;
    const open = () =>
      openSqliteCoreMemory(db, async () =>
        permitted ? [{ ...nextScope, label: '个人记忆', writable: true }] : []
      );
    let memory = await open();
    expect(await memory.current(null, nextScope)).toMatchObject({ ...record, scope: nextScope });
    expect(await memory.save(null, { ...input, scope: nextScope })).toEqual({
      id,
      revision: 1,
      replayed: true
    });
    await expect(
      memory.save(null, { ...input, scope: nextScope, body: '不同内容' })
    ).rejects.toMatchObject({ code: 'memory_conflict' });
    memory.close();
    await memory.drain();
    memory = await open();
    expect(await memory.current(null, nextScope)).toMatchObject({ id, body: '原有记忆' });
    expect((await memory.history(null, nextScope))[0]).toMatchObject({
      revision: 1,
      memory: { text: '原有记忆' }
    });
    permitted = false;
    await expect(memory.current(null, nextScope)).rejects.toMatchObject({ code: 'memory_denied' });
    memory.close();
    await memory.drain();
  });

  it('creates an owner and sealed device key without any account, credential, membership or placeholder identity', async () => {
    const store = await openSqliteLocalOwnerStore(db, options());
    const login = await store.bootstrap({ ip: null, userAgent: 'KeeCo test host' });
    expect(login.owner.ownerId).toMatch(/^[a-f0-9-]{14}7[a-f0-9-]{21}$/);
    expect(login.owner.ownerId).not.toBe(login.owner.userId);
    expect(await store.resolve(login.token)).toEqual({
      owner: login.owner,
      session: login.session
    });
    for (const table of [
      'identity_accounts',
      'identity_account_credentials',
      'identity_account_sessions',
      'identity_account_memberships',
      'identity_local_defaults'
    ]) {
      expect((await db.query(`SELECT * FROM ${table}`)).rows).toEqual([]);
    }
    expect((await db.query('SELECT email,display_name FROM identity_users')).rows).toEqual([
      { email: '', display_name: '' }
    ]);
    const saved = (await db.query('SELECT * FROM host_device_keys')).rows[0]!;
    const key = await sealer.unseal(
      String(saved.sealed_key),
      new TextEncoder().encode(login.owner.deviceId)
    );
    expect(key).toHaveLength(43);
    expect(saved.key_hash).not.toBe(key);
    expect(await store.view(login.owner)).not.toHaveProperty('accountId');
    expect(await store.view(login.owner)).not.toHaveProperty('email');
  });

  it('projects remote account links without changing or exposing a local account', async () => {
    const store = await openSqliteLocalOwnerStore(db, options());
    const owner = await store.ensure();
    const links = openSqliteAccountConnections(db, sealer);
    const remoteAccount = newEntityId();
    const link = await links.begin({
      ownerId: owner.ownerId,
      accountId: remoteAccount,
      deviceId: newEntityId(),
      baseUrl: 'https://remote.example.test',
      targetScope: newEntityId()
    });
    await links.suspend(link, 'isolated-device-proof');
    await links.activate(link);
    const view = await store.view(owner);
    expect(view.kind).toBe('local-owner');
    expect(view.ownerId).toBe(owner.ownerId);
    expect(view).not.toHaveProperty('accountId');
    expect(view.accountLinks).toEqual([
      {
        linkId: link.id,
        accountId: remoteAccount,
        authority: link.baseUrl,
        displayName: '',
        state: 'active'
      }
    ]);
    expect(JSON.stringify(view)).not.toContain('isolated-device-proof');
    await links.finish(link);
    expect((await store.view(owner)).accountLinks[0]?.state).toBe('disconnected');
    expect(await store.current()).toEqual(owner);
    expect((await db.query('SELECT id FROM identity_accounts')).rows).toEqual([]);
  });

  it('preserves legacy identities and business references, migrates known cookies, and reopens with the same owner', async () => {
    const legacy = await openSqliteAccountIdentityStore(db, {
      sessionTtlMs: 60_000,
      rememberMeTtlMs: 60_000
    });
    const login = await legacy.localDefault({ ip: null, userAgent: null });
    const accountId = login.login.principal.authentication.accountId;
    const oldUser = await legacy.ownerUser(accountId);
    await db.query(
      'CREATE TABLE migration_resource_evidence(id TEXT PRIMARY KEY,tenant_id TEXT,user_id TEXT,body TEXT)'
    );
    await db.query('INSERT INTO migration_resource_evidence VALUES(?,?,?,?)', [
      'existing',
      oldUser!.tenantId,
      oldUser!.userId,
      'preserved'
    ]);
    const before = (await db.query('SELECT * FROM identity_accounts')).rows;
    let store = await openSqliteLocalOwnerStore(db, options());
    const owner = await store.ensure();
    expect(owner.userId).toBe(oldUser!.userId);
    expect(owner.tenantId).toBe(oldUser!.tenantId);
    expect(await store.canResume(login.login.token)).toBe(true);
    expect(await legacy.resolve(login.login.token)).toBeNull();
    await expect(legacy.localDefault({ ip: null, userAgent: null })).rejects.toThrow(
      'local_account_bootstrap_retired'
    );
    expect(await store.canResume('foreign-token')).toBe(false);
    expect((await db.query('SELECT * FROM identity_accounts')).rows).toEqual(before);
    expect((await db.query('SELECT * FROM migration_resource_evidence')).rows[0]?.body).toBe(
      'preserved'
    );
    await db.close();
    db = await SqliteDatabase.open(join(directory, 'owner.sqlite'));
    store = await openSqliteLocalOwnerStore(db, options());
    expect(await store.ensure()).toEqual(owner);
    expect((await db.query('SELECT * FROM host_owner_legacy_accounts')).rows).toHaveLength(1);
  });

  it('rolls back the whole bootstrap on persistence failure and can retry without losing the legacy owner', async () => {
    const store = await openSqliteLocalOwnerStore(db, options());
    await db.query(
      "CREATE TRIGGER fail_owner_audit BEFORE INSERT ON identity_audit_log BEGIN SELECT RAISE(ABORT,'test interruption'); END"
    );
    await expect(store.ensure()).rejects.toThrow();
    for (const table of ['host_owners', 'host_device_keys', 'identity_tenants', 'identity_users'])
      expect((await db.query(`SELECT * FROM ${table}`)).rows).toEqual([]);
    await db.query('DROP TRIGGER fail_owner_audit');
    await expect(store.ensure()).resolves.toMatchObject({ kind: 'local-owner' });
  });

  it('fails closed when the keyring is unavailable, with no partially initialized owner', async () => {
    const store = await openSqliteLocalOwnerStore(db, {
      ...options(),
      sealer: {
        ...sealer,
        activeKeyId: async () => {
          throw new Error('keyring unavailable');
        }
      }
    });
    await expect(store.ensure()).rejects.toThrow('keyring unavailable');
    expect((await db.query('SELECT * FROM host_owners')).rows).toEqual([]);
  });

  it('does not resume revoked sessions or recreate an inactive owner', async () => {
    const store = await openSqliteLocalOwnerStore(db, options());
    const login = await store.bootstrap({ ip: null, userAgent: null });
    await db.query('UPDATE host_access_sessions SET revoked_at=?', [new Date().toISOString()]);
    expect(await store.resolve(login.token)).toBeNull();
    expect(await store.canResume(login.token)).toBe(false);
    await db.query("UPDATE identity_users SET status='suspended'");
    await expect(store.ensure()).rejects.toThrow('local_owner_inactive');
    expect((await db.query('SELECT * FROM host_owners')).rows).toHaveLength(1);
  });

  it('does not resume a session whose stored expiry cannot be parsed', async () => {
    const store = await openSqliteLocalOwnerStore(db, options());
    const login = await store.bootstrap({ ip: null, userAgent: null });
    expect(await store.resolve(login.token)).not.toBeNull();
    await db.query("UPDATE host_access_sessions SET expires_at='not-a-timestamp'");
    expect(await store.resolve(login.token)).toBeNull();
  });

  it('revalidates the live owner and device key on each session read', async () => {
    const store = await openSqliteLocalOwnerStore(db, options());
    const login = await store.bootstrap({ ip: null, userAgent: null });
    expect((await store.resolve(login.token))?.owner).toEqual(login.owner);
    await db.query("UPDATE identity_users SET status='suspended'");
    await expect(store.resolve(login.token)).rejects.toThrow('local_owner_inactive');
    await db.query("UPDATE identity_users SET status='active'");
    await db.query('DELETE FROM host_device_keys');
    await expect(store.resolve(login.token)).rejects.toThrow('local_owner_device_key_unavailable');
  });

  it('refuses a copied database without its device key, without changing owner or session', async () => {
    const store = await openSqliteLocalOwnerStore(db, options());
    const login = await store.bootstrap({ ip: null, userAgent: null });
    const copied = await openSqliteLocalOwnerStore(db, {
      ...options(),
      sealer: {
        ...sealer,
        unseal: async () => {
          throw new Error('device key unavailable');
        }
      }
    });
    await expect(copied.ensure()).rejects.toThrow('device key unavailable');
    await expect(copied.resolve(login.token)).rejects.toThrow('device key unavailable');
    expect(await store.ensure()).toEqual(login.owner);
    expect(await store.resolve(login.token)).not.toBeNull();
  });

  it('keeps one owner across simultaneous bootstrap attempts', async () => {
    const store = await openSqliteLocalOwnerStore(db, options());
    const owners = await Promise.all([store.ensure(), store.ensure(), store.ensure()]);
    expect(new Set(owners.map((owner) => owner.ownerId)).size).toBe(1);
    expect((await db.query('SELECT * FROM host_device_keys')).rows).toHaveLength(1);
  });

  it('enforces local HTTP boundaries and issues only host sessions, including the old route alias', async () => {
    const owners = await openSqliteLocalOwnerStore(db, options());
    await owners.ensure();
    const app = Fastify();
    const bootstrapProofs = new LocalBootstrapProofs();
    registerLocalHostAuth(app, {
      bootstrapProofs,
      host: '127.0.0.1',
      origin: 'http://127.0.0.1:4310',
      owners,
      cookie: { name: 'isolated_owner', secure: false }
    });
    const headers = {
      host: '127.0.0.1:4310',
      origin: 'http://127.0.0.1:4310',
      'x-keeco-local-bootstrap': '1'
    };
    try {
      for (const changed of [
        { origin: 'https://untrusted.example' },
        { 'x-keeco-local-bootstrap': '' },
        { host: 'untrusted.example' },
        { 'x-forwarded-for': '203.0.113.1' },
        { forwarded: 'for=127.0.0.1' }
      ]) {
        const denied = await app.inject({
          method: 'POST',
          url: '/api/v1/auth/local-host',
          headers: { ...headers, 'x-keeco-local-proof': bootstrapProofs.issue(), ...changed }
        });
        expect(denied.statusCode).toBe(403);
        expect(denied.headers['set-cookie']).toBeUndefined();
      }
      expect(
        (
          await app.inject({
            method: 'POST',
            url: '/api/v1/auth/local-host',
            headers: { ...headers, 'x-keeco-local-proof': bootstrapProofs.issue() },
            remoteAddress: '203.0.113.1'
          })
        ).statusCode
      ).toBe(403);
      const results = await Promise.all(
        ['/api/v1/auth/local-host', '/api/v1/auth/local-default'].map((url) =>
          app.inject({ method: 'POST', url, headers })
        )
      );
      expect(results.map((r) => r.statusCode)).toEqual([200, 200]);
      expect(results[0]!.json()).toEqual(results[1]!.json());
      const response = results[0]!;
      expect(response.statusCode).toBe(200);
      expect(response.json()).toMatchObject({ kind: 'local-owner' });
      expect(response.json()).not.toHaveProperty('accountId');
      expect(String(response.headers['set-cookie'])).toContain('HttpOnly; SameSite=Strict');
      const cookie = String(response.headers['set-cookie']).split(';')[0]!;
      const token = cookie.slice(cookie.indexOf('=') + 1);
      expect(await owners.resolve(token)).not.toBeNull();
      expect(
        (
          await app.inject({
            method: 'POST',
            url: '/api/v1/auth/local-host',
            headers: { ...headers, cookie: 'isolated_owner=unknown' }
          })
        ).statusCode
      ).toBe(401);
      const alias = await app.inject({
        method: 'POST',
        url: '/api/v1/auth/local-default',
        headers: { ...headers, cookie }
      });
      expect(alias.json()).toEqual(response.json());
      expect((await db.query('SELECT * FROM identity_accounts')).rows).toEqual([]);
      expect((await db.query('SELECT * FROM identity_account_sessions')).rows).toEqual([]);
      expect((await db.query('SELECT * FROM host_access_sessions')).rows).toHaveLength(2);
    } finally {
      await app.close();
    }
  });

  it.each(['bundled', 'vite'])(
    'loads %s UI modules without resolving the owner cookie',
    async (ui) => {
      const owners = await openSqliteLocalOwnerStore(db, options());
      const { token } = await owners.bootstrap({ ip: null, userAgent: null });
      const resolve = vi.spyOn(owners, 'resolve');
      const host = '127.0.0.1';
      const headers = { host, cookie: `isolated_ui=${token}` };
      const staticRoot = await mkdtemp(join(directory, 'client-'));
      await writeFile(join(staticRoot, 'index.html'), 'KeeCo');
      await writeFile(join(staticRoot, 'main.js'), 'export {}');
      const app = await createLocalHttpApp({
        loggingLevel: 'silent',
        host,
        origin: `http://${host}`,
        cookie: { name: 'isolated_ui', secure: false },
        owners,
        resolveActor: () => owners.current(),
        status: () => ({ mode: 'personal-local', stage: 'data', capabilities: [] }),
        ...(ui === 'vite'
          ? { devUi: { upstream: 'http://127.0.0.1:5173', additionalOrigins: [] } }
          : { staticRoot })
      });
      const url = ui === 'vite' ? '/app/main.tsx?v=1' : '/main.js';
      if (ui === 'vite') {
        // Stop at the proxy boundary, after host and session hooks, without contacting a dev server.
        app.addHook('preHandler', async (request, reply) => {
          if (request.url === url) return reply.send('export {}');
        });
      }
      try {
        for (const method of ['GET', 'HEAD'] as const) {
          expect((await app.inject({ method, url, headers })).statusCode).toBe(200);
        }
        const foreign = await app.inject({
          url,
          headers: { ...headers, origin: 'https://other.example' }
        });
        expect(foreign.statusCode).toBe(403);
        expect(resolve).not.toHaveBeenCalled();
        const service = await app.inject({ url: '/api/v1/unknown.js', headers });
        expect(service.statusCode).toBe(404);
        expect(resolve).toHaveBeenCalledWith(token);
      } finally {
        await app.close();
      }
    }
  );

  it('authenticates business requests with a host cookie and never supplies an account principal', async () => {
    const owners = await openSqliteLocalOwnerStore(db, options());
    await owners.ensure();
    const bootstrapProofs = new LocalBootstrapProofs();
    const app = await createLocalHttpApp({
      bootstrapProofs,
      loggingLevel: 'silent',
      host: '127.0.0.1',
      origin: 'http://127.0.0.1:4310',
      cookie: { name: 'isolated_owner_http', secure: false },
      owners,
      resolveActor: () => owners.current(),
      status: () => ({ mode: 'personal-local', stage: 'data', capabilities: [] })
    });
    app.get('/api/v1/owner-bound-test', async (request) => ({
      owner: request.localActor,
      account: request.accountPrincipal
    }));
    const headers = { host: '127.0.0.1:4310', origin: 'http://127.0.0.1:4310' };
    try {
      const anonymous = await app.inject({
        url: '/api/v1/owner-bound-test',
        headers: { ...headers, 'x-keeco-host-channel': 'trusted' }
      });
      expect(anonymous.statusCode).toBe(401);
      expect(anonymous.headers['x-keeco-local-auth']).toBe('local-host');
      const login = await app.inject({
        method: 'POST',
        url: '/api/v1/auth/local-host',
        headers: {
          ...headers,
          'x-keeco-local-bootstrap': '1',
          'x-keeco-local-proof': bootstrapProofs.issue()
        }
      });
      expect(login.statusCode).toBe(200);
      const cookie = String(login.headers['set-cookie']).split(';')[0]!;
      const response = await app.inject({
        url: '/api/v1/owner-bound-test',
        headers: { ...headers, cookie }
      });
      expect(response.statusCode).toBe(200);
      expect(response.json()).toEqual({ owner: await owners.current(), account: null });
      await db.query('UPDATE host_access_sessions SET revoked_at=?', [new Date().toISOString()]);
      expect(
        (await app.inject({ url: '/api/v1/owner-bound-test', headers: { ...headers, cookie } }))
          .statusCode
      ).toBe(401);
    } finally {
      await app.close();
    }
  });

  it.each(['fresh', 'upgrade'] as const)(
    '%s: keeps project/session identity and command deduplication under the local owner',
    async (mode) => {
      let legacyActor: { tenantId: string; userId: string } | undefined;
      if (mode === 'upgrade') {
        const accounts = await openSqliteAccountIdentityStore(db, {
          sessionTtlMs: 60_000,
          rememberMeTtlMs: 60_000
        });
        const login = await accounts.localDefault({ ip: null, userAgent: null });
        legacyActor = (await accounts.ownerUser(login.login.principal.authentication.accountId))!;
      }
      const sessions = await openSqliteSessionStore(db);
      const projects = await openSqliteProjects(db);
      const input = {
        name: '保留项目',
        description: '原有描述',
        commandKey: 'owner-migration-create'
      };
      const before = legacyActor ? await projects.create(legacyActor, input) : null;
      const owners = await openSqliteLocalOwnerStore(db, options());
      const actor = await owners.ensure();
      const project = await projects.create(actor, input);
      if (before) expect(project).toEqual(before);
      expect((await projects.list(actor)).projects).toEqual([project]);
      expect(await projects.ownerId(actor)).toBe(actor.ownerId);
      await expect(projects.accountId(actor)).rejects.toThrow();
      const session = await sessions.createSession({
        sessionId: newEntityId(),
        tenantId: actor.tenantId,
        workspaceId: newEntityId(),
        ownerType: 'human',
        ownerId: actor.userId,
        title: '保留会话',
        now: new Date(),
        management: { commandKey: 'owner-session-create', projectId: project.id }
      });
      expect((await projects.sessionProjects(actor, [session.id]))[session.id]).toBe(project.id);
      await openSqliteProjects(db);
      expect((await projects.get(actor, project.id)).id).toBe(project.id);
      await expect(projects.list({ ...actor, userId: newEntityId() })).rejects.toThrow();
      expect((await db.query('SELECT owner_id FROM projects')).rows).toEqual([
        { owner_id: actor.ownerId }
      ]);
      expect((await db.query('SELECT * FROM identity_accounts')).rows).toHaveLength(
        mode === 'upgrade' ? 1 : 0
      );
      expect((await db.query('PRAGMA foreign_key_check')).rows).toEqual([]);
    }
  );

  it('migrates account-keyed resources with dependent foreign keys and preserves their IDs, values and child rows', async () => {
    const legacy = await openSqliteAccountIdentityStore(db, {
      sessionTtlMs: 60_000,
      rememberMeTtlMs: 60_000
    });
    const login = await legacy.localDefault({ ip: null, userAgent: null });
    const accountId = login.login.principal.authentication.accountId;
    await db.transaction([
      {
        script: true,
        sql: `
      CREATE TABLE owner_example_resources(id TEXT PRIMARY KEY,account_id TEXT NOT NULL REFERENCES identity_accounts(id),body BLOB NOT NULL,UNIQUE(account_id,id));
      CREATE INDEX owner_example_resources_body ON owner_example_resources(account_id);
      CREATE TABLE owner_example_children(id TEXT PRIMARY KEY,account_id TEXT NOT NULL,resource_id TEXT NOT NULL,FOREIGN KEY(account_id,resource_id) REFERENCES owner_example_resources(account_id,id));
      CREATE TABLE owner_example_references(id TEXT PRIMARY KEY,resource_id TEXT REFERENCES owner_example_resources(id));`
      },
      {
        sql: 'INSERT INTO owner_example_resources VALUES(?,?,?)',
        params: ['resource', accountId, new Uint8Array([0, 1, 255])]
      },
      {
        sql: 'INSERT INTO owner_example_children VALUES(?,?,?)',
        params: ['child', accountId, 'resource']
      },
      { sql: "INSERT INTO owner_example_references VALUES('reference','resource')" }
    ]);
    const store = await openSqliteLocalOwnerStore(db, options());
    const owner = await store.ensure();
    const tables = [
      { table: 'owner_example_resources', legacyColumn: 'account_id', ownerColumn: 'owner_id' },
      { table: 'owner_example_children', legacyColumn: 'account_id', ownerColumn: 'owner_id' }
    ];
    await migrateLocalOwnerTables(db, 'example', tables);
    await migrateLocalOwnerTables(db, 'example', tables);
    const rows = (await db.query('SELECT * FROM owner_example_resources')).rows;
    expect(rows).toEqual([
      { id: 'resource', owner_id: owner.ownerId, body: new Uint8Array([0, 1, 255]) }
    ]);
    expect((await db.query('SELECT * FROM owner_example_children')).rows).toEqual([
      { id: 'child', owner_id: owner.ownerId, resource_id: 'resource' }
    ]);
    expect((await db.query('SELECT * FROM owner_example_references')).rows).toEqual([
      { id: 'reference', resource_id: 'resource' }
    ]);
    expect((await db.query('PRAGMA foreign_key_check')).rows).toEqual([]);
    await db.query('INSERT INTO owner_example_resources VALUES(?,?,?)', [
      'next',
      owner.ownerId,
      new Uint8Array([2])
    ]);
    expect((await db.query('SELECT * FROM identity_accounts')).rows).toHaveLength(1);
  });

  it('rebuilds an account-keyed table that an authority trigger on another table still names', async () => {
    const legacy = await openSqliteAccountIdentityStore(db, {
      sessionTtlMs: 60_000,
      rememberMeTtlMs: 60_000
    });
    await legacy.localDefault({ ip: null, userAgent: null });
    const owner = await (await openSqliteLocalOwnerStore(db, options())).ensure();
    await db.transaction([
      {
        script: true,
        sql: `
      CREATE TABLE sync_handoffs(transfer_id TEXT PRIMARY KEY, tenant_id TEXT NOT NULL, resource_kind TEXT NOT NULL, resource_id TEXT NOT NULL, phase TEXT NOT NULL);
      CREATE TABLE sync_handoff_local_owners(transfer_id TEXT PRIMARY KEY REFERENCES sync_handoffs(transfer_id), tenant_id TEXT NOT NULL, user_id TEXT NOT NULL, account_id TEXT NOT NULL, pairing_id TEXT NOT NULL, grant_id TEXT NOT NULL, role TEXT NOT NULL);
      CREATE TABLE agent_runs(id TEXT PRIMARY KEY, session_id TEXT, tenant_id TEXT);
      CREATE TRIGGER agent_runs_session_authority_insert BEFORE INSERT ON agent_runs
        WHEN NEW.session_id IS NOT NULL AND EXISTS(
          SELECT 1 FROM sync_handoffs h JOIN sync_handoff_local_owners o ON o.transfer_id=h.transfer_id
          WHERE h.resource_kind='session' AND h.resource_id=NEW.session_id AND o.tenant_id=NEW.tenant_id AND o.role='source'
          AND h.phase IN ('freezing','snapshot-ready','target-prepared','source-sealed','target-active','completed'))
        BEGIN SELECT RAISE(ABORT,'session_authority_frozen_or_sealed'); END`
      }
    ]);
    await migrateLocalOwnerTables(db, 'sync_handoff_owners', [
      { table: 'sync_handoff_local_owners', legacyColumn: 'account_id', ownerColumn: 'owner_id' }
    ]);
    const columns = (await db.query('PRAGMA table_info(sync_handoff_local_owners)')).rows.map(
      (row) => String(row.name)
    );
    expect(columns).toContain('owner_id');
    expect(columns).not.toContain('account_id');
    expect(
      (
        await db.query(
          "SELECT name FROM sqlite_master WHERE name='agent_runs_session_authority_insert'"
        )
      ).rows
    ).toEqual([{ name: 'agent_runs_session_authority_insert' }]);
    await db.query("INSERT INTO agent_runs(id, session_id, tenant_id) VALUES('run','session',?)", [
      owner.tenantId
    ]);
    expect((await db.query('SELECT id FROM agent_runs')).rows).toEqual([{ id: 'run' }]);
  });

  it('preserves reviewed cascading leaf rows and rejects unreviewed cascades', async () => {
    const legacy = await openSqliteAccountIdentityStore(db, {
      sessionTtlMs: 60_000,
      rememberMeTtlMs: 60_000
    });
    const login = await legacy.localDefault({ ip: null, userAgent: null });
    const accountId = login.login.principal.authentication.accountId;
    await db.query(
      'CREATE TABLE owner_parent(id TEXT PRIMARY KEY,account_id TEXT REFERENCES identity_accounts(id))'
    );
    await db.query(
      'CREATE TABLE owner_parts(parent_id TEXT REFERENCES owner_parent(id) ON DELETE CASCADE,position INTEGER,body BLOB,PRIMARY KEY(parent_id,position))'
    );
    await db.query('INSERT INTO owner_parent VALUES(?,?)', ['parent', accountId]);
    await db.query('INSERT INTO owner_parts VALUES(?,?,?)', [
      'parent',
      7,
      new Uint8Array([0, 255, 12])
    ]);
    const owner = await (await openSqliteLocalOwnerStore(db, options())).ensure();
    const table = { table: 'owner_parent', legacyColumn: 'account_id', ownerColumn: 'owner_id' };
    await expect(migrateLocalOwnerTables(db, 'cascade', [table])).rejects.toThrow(
      'cascading_child'
    );
    const before = (await db.query('SELECT * FROM owner_parts')).rows;
    await migrateLocalOwnerTables(db, 'cascade', [{ ...table, preserveChildren: ['owner_parts'] }]);
    await migrateLocalOwnerTables(db, 'cascade', [{ ...table, preserveChildren: ['owner_parts'] }]);
    expect((await db.query('SELECT * FROM owner_parts')).rows).toEqual(before);
    expect((await db.query('SELECT * FROM host_owner_backup_owner_parts')).rows).toEqual(before);
    expect((await db.query('SELECT owner_id FROM owner_parent')).rows[0]?.owner_id).toBe(
      owner.ownerId
    );
    expect((await db.query('PRAGMA foreign_key_check')).rows).toEqual([]);
    await db.query("DELETE FROM owner_parent WHERE id='parent'");
    expect((await db.query('SELECT * FROM owner_parts')).rows).toEqual([]);
  });

  it('migrates interaction resources and controller leases atomically, preserving original receipts', async () => {
    const legacy = await openSqliteAccountIdentityStore(db, {
      sessionTtlMs: 60_000,
      rememberMeTtlMs: 60_000
    });
    const login = await legacy.localDefault({ ip: null, userAgent: null });
    const accountId = login.login.principal.authentication.accountId;
    const owner = await (await openSqliteLocalOwnerStore(db, options())).ensure();
    const resourceId = newEntityId(),
      nodeId = newEntityId(),
      activationId = newEntityId(),
      leaseId = newEntityId(),
      operationId = newEntityId(),
      callId = newEntityId(),
      attachmentId = newEntityId(),
      sessionId = newEntityId();
    const at = '2026-10-01T00:00:00.000Z',
      later = '2026-10-01T00:00:01.000Z';
    const launchSpec = {
      resourceId,
      kind: 'browser',
      nodeId,
      providerId: 'playwright',
      providerVersion: '1.0.0',
      launchMode: 'attach',
      attachEndpointId: 'endpoint-1'
    };
    const receipt = { execution: 'confirmed', steps: [1, 2] };
    const delivery = (id: string, filename: string, createdAt: string) => [
      id,
      {
        id,
        callId,
        resourceId,
        ownerAccountId: accountId,
        attachmentId,
        filename,
        byteSize: 3,
        createdAt
      }
    ];
    const snapshot = {
      resources: [
        [
          resourceId,
          {
            id: resourceId,
            scope: { tenantId: owner.tenantId, workspaceId: newEntityId() },
            ownerAccountId: accountId,
            nodeId,
            kind: 'browser',
            exclusivityKey: null,
            launchSpec,
            status: 'active',
            statusReason: null,
            fence: '2',
            quiescentPending: false,
            version: 4,
            createdAt: at,
            updatedAt: later
          }
        ]
      ],
      activations: [
        [
          activationId,
          {
            id: activationId,
            resourceId,
            generation: 1,
            hostLaunchGeneration: 1,
            status: 'ready',
            createdAt: at,
            closedAt: null
          }
        ]
      ],
      leases: [
        [
          leaseId,
          {
            id: leaseId,
            resourceId,
            activationId,
            holder: { kind: 'controller', accountId },
            mode: 'human',
            fence: '2',
            deadlineAt: '2099-01-01T00:00:00.000Z',
            status: 'active',
            revokedReason: null,
            createdAt: at,
            releasedAt: null,
            revokedAt: null
          }
        ]
      ],
      operations: [
        [
          operationId,
          {
            id: operationId,
            authorityDomain: 'local',
            nodeId,
            invocationId: newEntityId(),
            runId: newEntityId(),
            resourceId,
            leaseId,
            fence: '2',
            argsDigest: 'digest',
            kind: 'action',
            state: 'settled',
            stateReason: null,
            deadlineAt: later,
            enqueuedAt: at,
            dispatchedAt: at,
            executingAt: at,
            settledAt: later,
            receipt
          }
        ]
      ],
      tombstones: [
        {
          id: newEntityId(),
          operationId: null,
          resourceId,
          leaseId: null,
          resourceFence: '1',
          reason: 'stop',
          createdAt: at
        }
      ],
      events: [
        [
          resourceId,
          [
            {
              resourceId,
              seq: 1,
              type: 'resource.ready',
              payload: { accountId },
              occurredAt: at
            }
          ]
        ]
      ],
      annotations: [],
      deliveries: [
        delivery(newEntityId(), 'first.txt', at),
        delivery(newEntityId(), 'replayed.txt', later)
      ],
      sessionLinks: [
        [
          `${sessionId}:${resourceId}`,
          { sessionId, resourceId, ownerAccountId: accountId, associatedAt: at }
        ]
      ],
      queueSeq: 1
    };
    const original = JSON.stringify(snapshot);
    await db.migrate('interaction', 1, [
      {
        sql: 'CREATE TABLE interaction_state(id INTEGER PRIMARY KEY CHECK(id=1),revision INTEGER NOT NULL,state TEXT NOT NULL CHECK(json_valid(state)))'
      }
    ]);
    await db.query('INSERT INTO interaction_state VALUES(1,1,?)', [original]);
    const migrated = await openSqliteInteractionStore(db);
    const resource = await migrated.getResource(resourceId);
    expect(resource).toMatchObject({ ownerSubjectId: owner.ownerId, fence: 2n, launchSpec });
    expect(await migrated.listResourcesByAttachEndpoint('endpoint-1')).toHaveLength(1);
    expect((await migrated.listActiveLeases())[0]?.holder).toEqual({
      kind: 'controller',
      subjectId: owner.ownerId
    });
    expect((await migrated.getOperation(operationId))?.receipt).toEqual(receipt);
    expect(await migrated.listResourceEvents(resourceId)).toEqual([
      expect.objectContaining({ seq: 1, payload: { accountId } })
    ]);
    expect((await migrated.listTombstones({ resourceId }))[0]?.resourceFence).toBe(1n);
    expect(await migrated.deliveriesForCall({ callId, ownerSubjectId: owner.ownerId })).toEqual([
      expect.objectContaining({ filename: 'replayed.txt', createdAt: later })
    ]);
    expect(await migrated.listResourceSessions(owner.ownerId, resourceId)).toEqual([sessionId]);
    expect(
      (await db.query('SELECT state FROM interaction_owner_legacy_state')).rows[0]?.state
    ).toBe(original);
    const reopened = await openSqliteInteractionStore(db);
    expect((await reopened.getResource(resourceId))?.version).toBe(4);
    expect(await reopened.listResourceEvents(resourceId)).toHaveLength(1);
    expect(
      JSON.parse(String((await db.query('SELECT state FROM interaction_state')).rows[0]?.state))
        .events
    ).toEqual(snapshot.events);
  });

  it('refuses unmapped resource ownership and rolls back every table without weakening foreign keys', async () => {
    const store = await openSqliteLocalOwnerStore(db, options());
    await store.ensure();
    await db.query(
      'CREATE TABLE owner_unmapped(id TEXT PRIMARY KEY,account_id TEXT NOT NULL,body TEXT)'
    );
    await db.query("INSERT INTO owner_unmapped VALUES('existing','unknown-account','original')");
    await expect(
      migrateLocalOwnerTables(db, 'unmapped', [
        { table: 'owner_unmapped', legacyColumn: 'account_id', ownerColumn: 'owner_id' }
      ])
    ).rejects.toThrow();
    expect((await db.query('SELECT * FROM owner_unmapped')).rows).toEqual([
      { id: 'existing', account_id: 'unknown-account', body: 'original' }
    ]);
    expect((await db.query('PRAGMA foreign_keys')).rows[0]?.foreign_keys).toBe(1);
    expect((await db.query('SELECT * FROM host_owner_migration_receipts')).rows).toEqual([]);
  });

  it('checkpoints expired host sessions so a wall-clock rollback cannot revive them', async () => {
    let nowMs = Date.parse('2026-06-01T00:00:00.000Z');
    const now = () => new Date(nowMs);
    const ownerStore = await openSqliteLocalOwnerStore(db, { ...options(), now });
    const login = await ownerStore.bootstrap({ ip: null, userAgent: null });
    nowMs += 120_000;
    expect(await ownerStore.resolve(login.token)).toBeNull();
    expect(
      (await db.query('SELECT floor FROM identity_trust_clock WHERE singleton=1')).rows[0]?.floor
    ).toBe(login.session.expiresAt);
    await db.close();
    db = await SqliteDatabase.open(join(directory, 'owner.sqlite'));
    nowMs = Date.parse('2026-06-01T00:00:30.000Z');
    const reopened = await openSqliteLocalOwnerStore(db, { ...options(), now });
    expect(await reopened.resolve(login.token)).toBeNull();
  });

  it('anchors renewed and fresh host sessions to the persisted trust floor', async () => {
    const t0 = Date.parse('2026-06-01T00:00:00.000Z');
    let nowMs = t0;
    const now = () => new Date(nowMs);
    const ownerStore = await openSqliteLocalOwnerStore(db, { ...options(), now });
    const first = await ownerStore.bootstrap({ ip: null, userAgent: null });
    const floor = new Date(t0 + 120_000).toISOString();
    await db.query(
      'INSERT INTO identity_trust_clock(singleton,floor) VALUES(1,?) ON CONFLICT(singleton) DO UPDATE SET floor=excluded.floor WHERE excluded.floor>identity_trust_clock.floor',
      [floor]
    );
    nowMs = t0 + 30_000;
    expect(await ownerStore.resolve(first.token)).toBeNull();
    const renewed = await ownerStore.renewExpiredSession(first.token);
    expect(renewed?.session.expiresAt).toBe(new Date(t0 + 180_000).toISOString());
    expect(renewed && (await ownerStore.resolve(renewed.token))).not.toBeNull();
    const fresh = await ownerStore.bootstrap({ ip: null, userAgent: null });
    expect(fresh.session.expiresAt).toBe(new Date(t0 + 180_000).toISOString());
  });

  it('does not resurrect expired management sessions after a wall-clock rollback', async () => {
    const t0 = Date.parse('2026-06-01T00:00:00.000Z');
    let nowMs = t0;
    const now = () => new Date(nowMs);
    const ownerStore = await openSqliteLocalOwnerStore(db, { ...options(), now });
    const host = await ownerStore.bootstrap({ ip: null, userAgent: null });
    const management = await openSqliteHostManagementSessions(db, { now });
    const sourceTokenHash = sha256Hex(host.token);
    const source = {
      sessionId: host.session.id,
      ownerId: host.owner.ownerId,
      userId: host.owner.userId,
      tenantId: host.owner.tenantId,
      sourceTokenHash
    };
    const tokenHash = sha256Hex('management-token');
    await management.create({
      id: 'management-session',
      source,
      credentialVersion: 'host-session',
      scope: {
        userId: host.owner.userId,
        tenantId: host.owner.tenantId,
        name: 'Owner',
        roles: ['tenant_admin']
      },
      tokenHash,
      expiresAt: new Date(t0 + 30_000).toISOString()
    });
    nowMs = t0 + 40_000;
    expect(await management.find({ tokenHash }, source)).toBeNull();
    await db.close();
    db = await SqliteDatabase.open(join(directory, 'owner.sqlite'));
    nowMs = t0 + 10_000;
    const reopened = await openSqliteHostManagementSessions(db, { now });
    expect(await reopened.find({ tokenHash }, source)).toBeNull();
  });

  it('refuses management sessions whose host session expiry cannot be parsed', async () => {
    const ownerStore = await openSqliteLocalOwnerStore(db, options());
    const host = await ownerStore.bootstrap({ ip: null, userAgent: null });
    const management = await openSqliteHostManagementSessions(db);
    const source = {
      sessionId: host.session.id,
      ownerId: host.owner.ownerId,
      userId: host.owner.userId,
      tenantId: host.owner.tenantId,
      sourceTokenHash: sha256Hex(host.token)
    };
    const tokenHash = sha256Hex('management-token');
    await management.create({
      id: 'management-session',
      source,
      credentialVersion: 'host-session',
      scope: {
        userId: host.owner.userId,
        tenantId: host.owner.tenantId,
        name: 'Owner',
        roles: ['tenant_admin']
      },
      tokenHash,
      expiresAt: new Date(Date.now() + 30_000).toISOString()
    });
    expect(await management.credential(source)).toEqual({
      version: 'host-session',
      passwordHash: null
    });
    expect(await management.find({ tokenHash }, source)).not.toBeNull();
    await db.query("UPDATE host_access_sessions SET expires_at='not-a-timestamp'");
    expect(await management.credential(source)).toBeNull();
    expect(await management.find({ tokenHash }, source)).toBeNull();
  });
});
