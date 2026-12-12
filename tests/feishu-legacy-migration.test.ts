import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, expect, it, vi } from 'vitest';
import { Context } from '@keeco/cordis';
import { newEntityId } from '@keeco/ids';
import { SqliteDatabase } from '@keeco/storage';
import { credentialKey } from '@keeco/credentials';
import { SecretsBox, generateMasterKey } from '@keeco/secrets';
import type { Decision, HostFacts, Principal } from '@keeco/contracts';
import {
  ConnectionsHost,
  EgressService,
  openSqliteConnectionCoreStore,
  ConnectorRegistry,
  providerCatalog
} from '@keeco/connections';
import { feishuProviderDefinition } from '../packages/plugins/src/modules/feishu/provider/provider.js';
import { createFeishuNativeCalendarConnector } from '../packages/plugins/src/modules/feishu/provider/calendar.js';
import { assertFeishuLegacyMigrationContract } from './helpers/feishu-legacy-migration-contract.js';
import { openSqliteCredentialStore } from './helpers/local-stores.js';

const cleanup: (() => Promise<unknown>)[] = [];
it.each(['web', 'worker', 'desktop', 'mobile'] as const)(
  'publishes Feishu legacy migration availability for the actual %s host',
  (profile) => {
    const registry = new ConnectorRegistry();
    registry.provider(feishuProviderDefinition());
    registry.connector(createFeishuNativeCalendarConnector());
    const catalog = providerCatalog(registry, {
      profile,
      platform: 'linux',
      arch: 'x64',
      publicIngress: true,
      loopbackCallback: false,
      keystore: 'server-kms',
      clis: {}
    });
    expect(catalog[0]!.connectors[0]).toMatchObject({
      legacyMigrationAvailable: profile === 'web' || profile === 'worker'
    });
    expect(JSON.stringify(catalog)).not.toMatch(/clientSecret|legacyPersonalApplication/);
    expect(catalog[0]!.manifest).toMatchObject({ authorizationScopes: ['offline_access'] });
  }
);
afterEach(async () => {
  for (const close of cleanup.splice(0).reverse()) await close();
});

it('preserves the shared application migration and reauthorization contract on SQLite', async () => {
  const f = await fixture();
  await assertFeishuLegacyMigrationContract({
    core: f.core,
    credentials: f.credentials,
    principal: f.principal,
    resolveAccountId: async () => f.accountId,
    query: (sql, params = []) => f.db.query(sql, params),
    rejectIndexInsert: async () => {
      await f.db.query(
        "CREATE TRIGGER reject_contract BEFORE INSERT ON connections BEGIN SELECT RAISE(ABORT, 'isolated_failure'); END",
        []
      );
    },
    allowIndexInsert: async () => {
      await f.db.query('DROP TRIGGER reject_contract', []);
    }
  });
});

async function fixture(profile: HostFacts['profile'] | null = 'web') {
  const root = await mkdtemp(join(tmpdir(), 'keeco-feishu-migration-'));
  cleanup.push(() => rm(root, { recursive: true, force: true }));
  const db = await SqliteDatabase.open(join(root, 'isolated.sqlite'));
  cleanup.push(() => db.close());
  const core = await openSqliteConnectionCoreStore(db);
  const credentials = await openSqliteCredentialStore(
    db,
    new SecretsBox({ masterKey: generateMasterKey() })
  );
  const ctx = new Context();
  cleanup.push(() => ctx.fiber.dispose());
  const scope = { tenantId: newEntityId(), userId: newEntityId() };
  const accountId = newEntityId();
  const policy = {
    refuseApp: false,
    offlineApp: false,
    appDecision: null as Decision | null,
    actions: [] as string[]
  };
  const principal: Principal = {
    kind: 'account',
    accountId,
    scope,
    proof: { kind: 'session', sessionId: newEntityId() }
  };
  const host = new ConnectionsHost(ctx, {
    store: credentials,
    coreStore: core,
    egress: new EgressService(ctx),
    resolveAccountId: async () => accountId,
    hostFacts:
      profile === null
        ? null
        : {
            profile,
            platform: 'linux',
            arch: 'x64',
            publicIngress: true,
            loopbackCallback: false,
            keystore: 'server-kms',
            clis: {}
          },
    authorization: {
      authorize: async (request) => {
        policy.actions.push(request.action);
        if (request.action === 'connection.app.manage') {
          if (policy.appDecision) return policy.appDecision;
          if (policy.offlineApp) throw new Error('isolated policy outage');
          if (policy.refuseApp)
            return { effect: 'deny', decisionId: newEntityId(), reason: 'isolated_refusal' };
        }
        return {
          effect: 'allow',
          decisionId: newEntityId(),
          policyVersion: 'isolated',
          expiresAt: null,
          obligations: []
        };
      }
    }
  });
  host.registry.provider(feishuProviderDefinition());
  host.registry.connector(createFeishuNativeCalendarConnector());
  const make = async (subject = 'original-subject', overrides: Record<string, unknown> = {}) => {
    const connectionId = newEntityId();
    const payload = {
      connectionId,
      connectorId: 'feishu-calendar',
      ownerAccountId: accountId,
      visibility: 'personal',
      accountLabel: 'Original owner',
      grantedOperations: ['list-calendars'],
      status: 'active',
      authorizationMethod: 'oauth',
      connectedAt: '2026-10-20T00:00:00.000Z',
      credentialRevision: 3,
      expiresAt: '2026-10-20T01:00:00.000Z',
      credential: {
        clientId: 'cli_original',
        clientSecret: 'isolated-original-app-secret',
        accessToken: 'isolated-original-access',
        refreshToken: 'isolated-original-refresh',
        expiresAt: 1792458000000,
        refreshExpiresAt: 1792544400000,
        subject,
        tenant: 'original-tenant',
        label: 'Original owner',
        scopes: ['calendar:calendar:read'],
        tokenVersion: 'v3'
      },
      ...overrides
    };
    await credentials.modifyRecord(
      scope.tenantId,
      credentialKey('connection', connectionId),
      () => payload
    );
    const sealed = (
      await db.query(
        "SELECT sealed_payload FROM credential_records WHERE scope='connection' AND record_id=?",
        [connectionId]
      )
    ).rows[0]!.sealed_payload;
    return { connectionId, payload, sealed };
  };
  return {
    db,
    core,
    credentials,
    scope,
    principal,
    accountId,
    policy,
    host,
    make,
    migrate: (id: string) => host.legacyMigration!.migrate(principal, id)
  };
}

it('migrates Feishu app and external identity atomically while retaining ciphertext, ID and reauthorization boundaries', async () => {
  const f = await fixture();
  const old = await f.make();
  const migrated = await f.migrate(old.connectionId);
  expect(migrated).toMatchObject({
    connectionId: old.connectionId,
    providerId: 'feishu',
    status: 'reauth_required',
    enabledOperations: ['list-calendars'],
    grantedScopes: [],
    credentialRevision: 3,
    authMethod: 'device-code'
  });
  expect(migrated.providerAppId).toBeTruthy();
  expect(migrated.externalAccountId).toBeTruthy();
  const app = await f.core.appOf(migrated.providerAppId!);
  expect(app).toMatchObject({
    providerId: 'feishu',
    appType: 'personal',
    clientType: 'confidential',
    clientId: 'cli_original',
    owner: { kind: 'account', id: f.accountId },
    status: 'active'
  });
  expect(
    await f.credentials.readRecord(f.scope.tenantId, credentialKey('provider-app', app!.appId))
  ).toEqual({ clientSecret: 'isolated-original-app-secret' });
  expect(
    (
      await f.db.query(
        'SELECT provider_id,provider_app_id,subject,tenant_key FROM connection_external_accounts WHERE id=?',
        [migrated.externalAccountId!]
      )
    ).rows
  ).toEqual([
    {
      provider_id: 'feishu',
      provider_app_id: app!.appId,
      subject: 'original-subject',
      tenant_key: 'original-tenant'
    }
  ]);
  expect(
    await f.credentials.readRecord(f.scope.tenantId, credentialKey('connection', old.connectionId))
  ).toEqual(old.payload);
  expect(
    (
      await f.db.query(
        'SELECT source_sealed_payload FROM connection_legacy_migrations WHERE connection_id=?',
        [old.connectionId]
      )
    ).rows
  ).toEqual([{ source_sealed_payload: old.sealed }]);
  expect(await f.migrate(old.connectionId)).toEqual(migrated);
  const second = await f.make('second-subject');
  expect(await f.migrate(second.connectionId)).toMatchObject({ providerAppId: app!.appId });
  expect(await f.core.listApps({ providerId: 'feishu' })).toHaveLength(1);
  const sameIdentity = await f.make();
  expect(await f.migrate(sameIdentity.connectionId)).toMatchObject({
    providerAppId: app!.appId,
    externalAccountId: migrated.externalAccountId
  });
  expect(JSON.stringify(migrated)).not.toMatch(/isolated-original|clientSecret|refreshToken/);
});

it.each(['refuseApp', 'offlineApp'] as const)(
  'does not create an application when management authorization is %s',
  async (mode) => {
    const f = await fixture();
    const old = await f.make();
    f.policy[mode] = true;
    await expect(f.migrate(old.connectionId)).rejects.toMatchObject({
      code: mode === 'refuseApp' ? 'authorization_refused' : 'authorization_offline'
    });
    expect(f.policy.actions).toEqual(['connection.authorize', 'connection.app.manage']);
    expect(await f.core.listApps({ providerId: 'feishu' })).toEqual([]);
    expect(await f.core.connectionOf(old.connectionId)).toBeNull();
    expect((await f.db.query('SELECT * FROM connection_legacy_migrations', [])).rows).toEqual([]);
  }
);

it.each([
  [{ effect: 'step_up', decisionId: newEntityId(), method: 'password' }, 'authorization_step_up'],
  [
    { effect: 'approval_required', decisionId: newEntityId(), approval: 'external-write' },
    'authorization_approval_required'
  ],
  [
    { effect: 'unavailable', decisionId: newEntityId(), reason: 'no_evaluator' },
    'authorization_offline'
  ]
] satisfies [Decision, string][])(
  'retains a pending management decision without creating an application: %j',
  async (decision, code) => {
    const f = await fixture();
    const old = await f.make();
    f.policy.appDecision = decision;
    await expect(f.migrate(old.connectionId)).rejects.toMatchObject({ code });
    expect(await f.core.listApps({ providerId: 'feishu' })).toEqual([]);
    expect(await f.core.connectionOf(old.connectionId)).toBeNull();
    expect(
      (await f.db.query("SELECT * FROM credential_records WHERE scope='provider-app'", [])).rows
    ).toEqual([]);
  }
);

it.each(['desktop', 'mobile', null] as const)(
  'rejects confidential migration on %s without writing resources',
  async (profile) => {
    const f = await fixture(profile);
    const old = await f.make();
    await expect(f.migrate(old.connectionId)).rejects.toMatchObject({
      code: 'migration_unsupported'
    });
    expect(await f.core.listApps({ providerId: 'feishu' })).toEqual([]);
    expect(await f.core.connectionOf(old.connectionId)).toBeNull();
  }
);

it.each([
  { ownerAccountId: newEntityId() },
  { ownerId: newEntityId() },
  { visibility: 'enterprise' },
  { authorizationMethod: 'access-token' },
  { grantedOperations: ['delete-calendar'] }
])('rejects unproven or unmappable legacy grants %j', async (overrides) => {
  const f = await fixture();
  const old = await f.make('original-subject', overrides);
  await expect(f.migrate(old.connectionId)).rejects.toBeDefined();
  expect(await f.core.listApps({ providerId: 'feishu' })).toEqual([]);
  expect(await f.core.connectionOf(old.connectionId)).toBeNull();
});

it('retains revocation and refuses a mismatching external tenant or retired application', async () => {
  const f = await fixture('worker');
  const old = await f.make('original-subject', { status: 'revoked' });
  const migrated = await f.migrate(old.connectionId);
  expect(migrated).toMatchObject({ status: 'revoked', grantedScopes: [] });
  const conflicting = await f.make();
  await f.db.query('UPDATE connection_external_accounts SET tenant_key=? WHERE id=?', [
    'different-tenant',
    migrated.externalAccountId!
  ]);
  await expect(f.migrate(conflicting.connectionId)).rejects.toMatchObject({
    code: 'migration_conflict'
  });
  expect(await f.core.connectionOf(conflicting.connectionId)).toBeNull();
  await f.db.query("UPDATE connection_provider_apps SET status='retired' WHERE id=?", [
    migrated.providerAppId!
  ]);
  const another = await f.make('another-subject');
  await expect(f.migrate(another.connectionId)).rejects.toMatchObject({
    code: 'migration_conflict'
  });
  expect((await f.core.appOf(migrated.providerAppId!))?.status).toBe('retired');
});

it('refuses publication when a reused app secret rotates after its plaintext was checked', async () => {
  const f = await fixture();
  const first = await f.make();
  const migrated = await f.migrate(first.connectionId);
  const old = await f.make('second-subject');
  const readRecord = f.credentials.readRecord.bind(f.credentials);
  const key = credentialKey('provider-app', migrated.providerAppId!);
  const spy = vi
    .spyOn(f.credentials, 'readRecord')
    .mockImplementation(async (tenant, address, reader) => {
      const result = await readRecord(tenant, address, reader);
      if (address === key && reader) {
        spy.mockRestore();
        await f.credentials.modifyRecord(tenant, address, () => ({
          clientSecret: 'rotated-during-migration'
        }));
      }
      return result;
    });
  await expect(f.migrate(old.connectionId)).rejects.toMatchObject({ code: 'migration_conflict' });
  expect(await f.core.connectionOf(old.connectionId)).toBeNull();
  expect((await f.db.query('SELECT * FROM connection_external_accounts', [])).rows).toHaveLength(1);
  expect((await f.db.query('SELECT * FROM connection_legacy_migrations', [])).rows).toHaveLength(1);
  expect(await f.credentials.readRecord(f.scope.tenantId, key)).toEqual({
    clientSecret: 'rotated-during-migration'
  });
});

it('rolls back new app, secret, external identity and receipt when publishing the connection fails', async () => {
  const f = await fixture();
  const old = await f.make();
  await f.db.query(
    "CREATE TRIGGER reject_migration BEFORE INSERT ON connections BEGIN SELECT RAISE(ABORT, 'isolated_failure'); END",
    []
  );
  await expect(f.migrate(old.connectionId)).rejects.toBeDefined();
  for (const table of [
    'connection_provider_apps',
    'connection_external_accounts',
    'connection_legacy_migrations',
    'connections'
  ])
    expect((await f.db.query(`SELECT * FROM ${table}`, [])).rows).toEqual([]);
  expect(
    (await f.db.query("SELECT * FROM credential_records WHERE scope='provider-app'", [])).rows
  ).toEqual([]);
  expect(
    await f.credentials.readRecord(f.scope.tenantId, credentialKey('connection', old.connectionId))
  ).toEqual(old.payload);
  await f.db.query('DROP TRIGGER reject_migration', []);
  await expect(f.migrate(old.connectionId)).resolves.toMatchObject({ status: 'reauth_required' });
});

it('does not overwrite an existing personal app secret or migrate a confidential app on desktop', async () => {
  const f = await fixture();
  const old = await f.make();
  const app = await f.core.saveApp({
    providerId: 'feishu',
    appType: 'personal',
    clientType: 'confidential',
    tenantId: f.scope.tenantId,
    owner: { kind: 'account', id: f.accountId },
    clientId: 'cli_original',
    redirectUris: []
  });
  await f.credentials.modifyRecord(
    f.scope.tenantId,
    credentialKey('provider-app', app.appId),
    () => ({ clientSecret: 'different-current-secret' })
  );
  await expect(f.migrate(old.connectionId)).rejects.toMatchObject({ code: 'migration_conflict' });
  expect(
    await f.credentials.readRecord(f.scope.tenantId, credentialKey('provider-app', app.appId))
  ).toEqual({ clientSecret: 'different-current-secret' });
  expect(await f.core.connectionOf(old.connectionId)).toBeNull();
  const desktop = await fixture('desktop');
  const localOld = await desktop.make();
  await expect(desktop.migrate(localOld.connectionId)).rejects.toMatchObject({
    code: 'migration_unsupported'
  });
  expect(await desktop.core.listApps({ providerId: 'feishu' })).toEqual([]);
});

it('reuses the same owner application across credential partitions without moving its secret', async () => {
  const f = await fixture();
  const partition = newEntityId();
  const app = await f.core.saveApp({
    providerId: 'feishu',
    appType: 'personal',
    clientType: 'confidential',
    tenantId: partition,
    owner: { kind: 'account', id: f.accountId },
    clientId: 'cli_original',
    redirectUris: []
  });
  const key = credentialKey('provider-app', app.appId);
  await f.credentials.modifyRecord(partition, key, () => ({
    clientSecret: 'isolated-original-app-secret'
  }));
  const old = await f.make();
  expect(await f.migrate(old.connectionId)).toMatchObject({ providerAppId: app.appId });
  expect((await f.core.appOf(app.appId))?.tenantId).toBe(partition);
  expect(await f.credentials.readRecord(f.scope.tenantId, key)).toBeUndefined();
  expect(await f.credentials.readRecord(partition, key)).toEqual({
    clientSecret: 'isolated-original-app-secret'
  });
});

it('rolls back a concurrent first-app collision and permits an explicit retry using the winning app', async () => {
  const f = await fixture();
  const first = await f.make();
  const second = await f.make('second-subject');
  const prepare = f.credentials.prepareRecord.bind(f.credentials);
  let entered = 0;
  let release!: () => void;
  const ready = new Promise<void>((resolve) => {
    release = resolve;
  });
  const spy = vi.spyOn(f.credentials, 'prepareRecord').mockImplementation(async (...args) => {
    const value = await prepare(...args);
    if (args[1].startsWith('provider-app/')) {
      entered++;
      if (entered === 2) release();
      await ready;
    }
    return value;
  });
  const results = await Promise.allSettled([
    f.migrate(first.connectionId),
    f.migrate(second.connectionId)
  ]);
  spy.mockRestore();
  expect(results.filter((result) => result.status === 'fulfilled')).toHaveLength(1);
  const rejected = results.find((result) => result.status === 'rejected');
  expect(rejected).toMatchObject({ reason: { code: 'migration_conflict' } });
  expect(await f.core.listApps({ providerId: 'feishu' })).toHaveLength(1);
  expect(
    (await f.db.query("SELECT * FROM credential_records WHERE scope='provider-app'", [])).rows
  ).toHaveLength(1);
  expect((await f.db.query('SELECT * FROM connection_legacy_migrations', [])).rows).toHaveLength(1);
  const retried = await Promise.all([
    f.migrate(first.connectionId),
    f.migrate(second.connectionId)
  ]);
  expect(retried[0]!.providerAppId).toBe(retried[1]!.providerAppId);
  expect((await f.db.query('SELECT * FROM connection_legacy_migrations', [])).rows).toHaveLength(2);
});
