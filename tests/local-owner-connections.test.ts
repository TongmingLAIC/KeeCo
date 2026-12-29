import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, expect, it } from 'vitest';
import { SqliteDatabase, type GuardStatement } from '@keeco/storage';
import { SecretsBox, generateMasterKey } from '@keeco/secrets';
import {
  openSqliteAccountConnections,
  openSqliteDeviceTrustStore,
  openSqliteAccountIdentityStore,
  openSqliteLocalOwnerStore
} from '@keeco/identity';
import { credentialKey } from '@keeco/credentials';
import {
  ConnectionsService,
  migrateSqliteProviderAppOwners,
  openSqliteConnectionCoreStore,
  personalOperations,
  requirePersonalGrant,
  type PersonalConnectorDefinition
} from '@keeco/connections';
import { newEntityId } from '@keeco/ids';
import { migrateLocalConnectorCredentials } from '../apps/api/src/local-connector-migration.js';
import { openSqliteCredentialStore } from './helpers/local-stores.js';

let root: string;
let db: SqliteDatabase;
const adapter: PersonalConnectorDefinition = {
  id: 'protocol-test',
  provider: 'protocol-test',
  version: '1.0.0',
  operations: personalOperations('protocol-test', [{ id: 'read', title: 'Read', effect: 'none' }]),
  invoke: requirePersonalGrant,
  personalGrant: {
    title: 'Protocol test',
    connect: async (input) => ({ token: input.token, accountId: 'provider-owned-id' }),
    refresh: async () => ({ kind: 'expired' }),
    invoke: async (_op, _credential, _input, context) => {
      await context.authority!.revalidate();
      return {
        ownerId: context.authority!.ownerId ?? null,
        accountId: context.authority!.accountId ?? null
      };
    }
  }
};
beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), 'keeco-owner-connections-'));
  db = await SqliteDatabase.open(join(root, 'isolated.sqlite'));
});
afterEach(async () => {
  await db.close();
  await rm(root, { recursive: true, force: true });
});

async function setup() {
  const box = new SecretsBox({ masterKey: generateMasterKey() });
  const accounts = await openSqliteAccountIdentityStore(db, {
    sessionTtlMs: 60_000,
    rememberMeTtlMs: 60_000
  });
  const old = await accounts.localDefault({ ip: null, userAgent: null });
  const accountId = old.login.principal.authentication.accountId;
  const user = (await accounts.ownerUser(accountId))!;
  const store = await openSqliteCredentialStore(db, box);
  const owner = await (
    await openSqliteLocalOwnerStore(db, {
      sessionTtlMs: 60_000,
      deviceName: 'isolated',
      sealer: {
        activeKeyId: async () => 'isolated',
        seal: async (text, aad) => box.encrypt(text, Buffer.from(aad ?? [])),
        unseal: async (text, aad) => box.decrypt(text, Buffer.from(aad ?? []))
      }
    })
  ).ensure();
  return { store, box, accountId, user, owner, aliases: new Map([[accountId, owner.ownerId]]) };
}

it('rekeys encrypted local credentials, preserves provider identity, and refuses cloud use of owner grants', async () => {
  const { store, box, accountId, user, owner, aliases } = await setup();
  // An old persisted grant, created through the actual shared protocol service.
  const web = new ConnectionsService({
    store,
    resolveAccountId: async () => accountId,
    adapters: [adapter]
  });
  const connection = await web.connect({
    ...user,
    connectorId: adapter.id,
    visibility: 'personal',
    account: { token: 'preserved-secret', accountLabel: 'Provider' }
  });
  const oldKey = credentialKey('meeting-agenda-feishu', accountId);
  await store.modifyRecord(user.tenantId, oldKey, () => ({
    app: { appId: 'external-app', appSecret: 'preserved-app-secret' }
  }));
  const before = (await db.query('SELECT sealed_payload FROM credential_records ORDER BY scope'))
    .rows;
  await migrateLocalConnectorCredentials(db, store, owner.ownerId, aliases);
  expect(
    (await db.query('SELECT sealed_payload FROM credential_owner_backup ORDER BY scope')).rows
  ).toEqual(before);
  expect(await store.readRecord(user.tenantId, oldKey)).toBeUndefined();
  expect(
    await store.readRecord(user.tenantId, credentialKey('meeting-agenda-feishu', owner.ownerId))
  ).toEqual({ app: { appId: 'external-app', appSecret: 'preserved-app-secret' } });
  const reopened = await openSqliteCredentialStore(db, box);
  await migrateLocalConnectorCredentials(db, reopened, owner.ownerId, aliases);
  const native = new ConnectionsService({
    store: reopened,
    resolveOwnerId: async () => owner.ownerId,
    legacyOwner: (id) => aliases.get(id) ?? null,
    adapters: [adapter]
  });
  expect(await native.listServices(user.tenantId, user.userId)).toEqual([
    { ...connection, ownerId: owner.ownerId, ownerAccountId: undefined }
  ]);
  const raw = await reopened.readRecord(
    user.tenantId,
    credentialKey('connection', connection.connectionId)
  );
  expect(raw).toMatchObject({
    ownerId: owner.ownerId,
    credential: { token: 'preserved-secret', accountId: 'provider-owned-id' }
  });
  expect(raw).not.toHaveProperty('ownerAccountId');
  expect(
    await native.invoke(
      user.tenantId,
      user.userId,
      { connectorId: adapter.id, connectionId: connection.connectionId, operations: ['read'] },
      'read',
      {}
    )
  ).toEqual({ ownerId: owner.ownerId, accountId: null });
  await expect(web.listServices(user.tenantId, user.userId)).rejects.toThrow(
    '本地所有者不是云端账号。'
  );
});

it('rolls back every credential change when any legacy owner is unmapped', async () => {
  const { store, user, owner, aliases, accountId } = await setup();
  await store.modifyRecord(
    user.tenantId,
    credentialKey('meeting-agenda-feishu', accountId),
    () => ({ app: { appSecret: 'retained' } })
  );
  await store.modifyRecord(user.tenantId, credentialKey('connection', newEntityId()), () => ({
    ownerAccountId: newEntityId(),
    connectorId: 'protocol-test'
  }));
  const before = (await db.query('SELECT * FROM credential_records ORDER BY scope')).rows;
  await expect(migrateLocalConnectorCredentials(db, store, owner.ownerId, aliases)).rejects.toThrow(
    'connector_legacy_owner_unresolved'
  );
  expect((await db.query('SELECT * FROM credential_records ORDER BY scope')).rows).toEqual(before);
  expect((await db.query('SELECT * FROM credential_owner_migration')).rows).toEqual([]);
});

it('moves only proven provider app owners and rolls back conflicting personal client IDs', async () => {
  const { accountId, owner, user } = await setup();
  const core = await openSqliteConnectionCoreStore(db);
  const declared = {
    providerId: 'feishu',
    appType: 'personal' as const,
    clientType: 'confidential' as const,
    tenantId: user.tenantId,
    redirectUris: ['https://example.test/callback']
  };
  const legacy = await core.saveApp({
    ...declared,
    clientId: 'legacy',
    owner: { kind: 'account', id: accountId }
  });
  const interim = await core.saveApp({
    ...declared,
    clientId: 'interim',
    owner: { kind: 'local-owner', id: user.userId }
  });
  const remote = await core.saveApp({
    ...declared,
    clientId: 'remote',
    owner: { kind: 'account', id: newEntityId() }
  });
  const orphan = await core.saveApp({
    ...declared,
    clientId: 'orphan',
    owner: { kind: 'account', id: accountId }
  });
  await db.query('UPDATE connection_provider_apps SET owner_kind=NULL,owner_id=NULL WHERE id=?', [
    orphan.appId
  ]);
  const local = { kind: 'local-owner' as const, id: owner.ownerId };
  const conflicting = await core.saveApp({ ...declared, clientId: legacy.clientId, owner: local });
  await expect(migrateSqliteProviderAppOwners(db)).rejects.toThrow();
  expect(await core.appOf(legacy.appId)).toEqual(legacy);
  expect(await core.appOf(interim.appId)).toEqual(interim);
  await db.query('DELETE FROM connection_provider_apps WHERE id=?', [conflicting.appId]);
  await migrateSqliteProviderAppOwners(db);
  await migrateSqliteProviderAppOwners(db);
  for (const app of [legacy, interim])
    expect(await core.appOf(app.appId)).toEqual({ ...app, owner: local });
  expect(await core.appOf(remote.appId)).toEqual(remote);
  expect(await core.appOf(orphan.appId)).toEqual({ ...orphan, owner: null });
});

it('binds revocation proof and link transitions to the whole link and preserves a reconnected credential', async () => {
  const { owner, box } = await setup();
  const sealer = {
    activeKeyId: async () => 'isolated',
    seal: async (text: string, aad?: Uint8Array) => box.encrypt(text, Buffer.from(aad ?? [])),
    unseal: async (text: string, aad?: Uint8Array) => box.decrypt(text, Buffer.from(aad ?? []))
  };
  const links = openSqliteAccountConnections(db, sealer);
  const trust = await openSqliteDeviceTrustStore(db, { outboundSealer: sealer });
  const old = await links.begin({
    ownerId: owner.ownerId,
    accountId: newEntityId(),
    deviceId: null,
    baseUrl: 'https://isolated.example',
    targetScope: 'example-target',
    instanceId: newEntityId()
  });
  await links.suspend(old, 'old-revocation-proof');
  const foreign = { ...old, accountId: newEntityId() };
  expect(await links.revocationKey(foreign)).toBeNull();
  await expect(links.recordDevice(foreign, newEntityId())).rejects.toThrow();
  await expect(links.activate({ ...old, ownerId: newEntityId() })).rejects.toThrow();
  await expect(
    links.suspend({ ...old, targetScope: 'another-target' }, 'another-proof')
  ).rejects.toThrow();
  await expect(links.finish({ ...old, baseUrl: 'https://another.example' })).rejects.toThrow();
  expect(await links.revocationKey(old)).toBe('old-revocation-proof');
  const deviceId = newEntityId();
  const bound = await links.recordDevice(old, deviceId);
  expect(await links.revocationKey(old)).toBeNull();
  await links.finish(bound);
  const initial = await links.begin({ ...old, accountId: newEntityId() });
  await links.suspend(initial, 'new-proof');
  const next = await links.recordDevice(initial, deviceId);
  expect(await links.revocationKey(bound)).toBeNull();
  expect(await links.revocationKey(next)).toBe('new-proof');
  const accountLink = { linkId: next.id, accountId: next.accountId, deviceId };
  await trust.recordOutboundCredential({
    targetScope: next.targetScope,
    deviceKey: 'new-device-credential',
    generation: 1,
    baseUrl: next.baseUrl,
    targetTenantId: newEntityId(),
    accountLink
  });
  await links.activate(next);
  await links.finish(bound);
  await expect(links.suspend(bound, 'obsolete')).rejects.toThrow();
  expect(await trust.outboundCredentialOf(next.targetScope)).toMatchObject({
    kind: 'ok',
    deviceKey: 'new-device-credential',
    accountLink
  });
});

it('rolls a credential write back when a verified owner alias disappears at commit', async () => {
  const { box, owner, accountId, user } = await setup();
  const checks: GuardStatement[] = [];
  const store = await openSqliteCredentialStore(db, box, {
    collect: (work) => work(),
    collected: () => checks
  });
  const key = credentialKey('connection', newEntityId());
  await store.modifyRecord(user.tenantId, key, () => ({
    ownerId: owner.ownerId,
    token: 'original'
  }));
  await db.query(`CREATE TRIGGER change_owner_during_seal AFTER UPDATE ON credential_records
    BEGIN DELETE FROM host_owner_legacy_accounts; END`);
  await expect(
    store.modifyRecord(user.tenantId, key, () => {
      checks.push({
        sql: 'SELECT 1 FROM host_owner_legacy_accounts WHERE account_id=? AND owner_id=?',
        params: [accountId, owner.ownerId],
        expectRows: 1
      });
      return { ownerId: owner.ownerId, token: 'replacement' };
    })
  ).rejects.toMatchObject({ code: 'engine_expectation_failed' });
  expect(await store.readRecord(user.tenantId, key)).toEqual({
    ownerId: owner.ownerId,
    token: 'original'
  });
  expect(
    (
      await db.query('SELECT owner_id FROM host_owner_legacy_accounts WHERE account_id=?', [
        accountId
      ])
    ).rows
  ).toEqual([{ owner_id: owner.ownerId }]);
});

it('resolves an old tool pin against live owner aliases for an already migrated shared credential', async () => {
  const { store, owner, accountId, user } = await setup();
  let aliasReads = 0;
  const service = new ConnectionsService({
    store,
    adapters: [adapter],
    resolveOwnerId: async () => owner.ownerId,
    legacyOwner: async (id, reader) => {
      aliasReads++;
      const row = (
        await (reader ?? db).query(
          'SELECT owner_id FROM host_owner_legacy_accounts WHERE account_id=?',
          [id]
        )
      ).rows[0];
      return row ? String(row.owner_id) : null;
    }
  });
  const connection = await service.connect({
    tenantId: user.tenantId,
    userId: user.userId,
    connectorId: adapter.id,
    visibility: 'organization',
    account: { token: 'retained' }
  });
  const selection = {
    connectorId: adapter.id,
    connectionId: connection.connectionId,
    operations: ['read']
  };
  const oldPin = { ...selection, expectedOwner: { accountId } };
  const invoke = () => service.invoke(user.tenantId, user.userId, oldPin, 'read', {});
  await expect(invoke()).resolves.toMatchObject({ ownerId: owner.ownerId });
  await db.query('DELETE FROM host_owner_legacy_accounts WHERE account_id=?', [accountId]);
  await expect(invoke()).rejects.toMatchObject({ code: 'connector_unauthorized' });
  const readsBefore = aliasReads;
  await expect(
    service.invoke(
      user.tenantId,
      user.userId,
      { ...selection, expectedOwner: { ownerId: owner.ownerId } },
      'read',
      {}
    )
  ).resolves.toMatchObject({ ownerId: owner.ownerId });
  expect(aliasReads).toBe(readsBefore);
  await db.query(
    'INSERT INTO host_owner_legacy_accounts(account_id,owner_id,migrated_at) VALUES(?,?,?)',
    [accountId, owner.ownerId, new Date().toISOString()]
  );
  await expect(invoke()).resolves.toMatchObject({ ownerId: owner.ownerId });
});
