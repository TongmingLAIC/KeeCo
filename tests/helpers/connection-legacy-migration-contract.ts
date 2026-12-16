import { expect } from 'vitest';
import { newEntityId } from '@keeco/ids';
import { credentialKey, type CredentialStore } from '@keeco/credentials';
import { ConnectionsService, type SqlConnectionCoreStore } from '@keeco/connections';

export async function assertLegacyMigrationContract(input: {
  core: SqlConnectionCoreStore;
  credentials: CredentialStore;
  query(
    sql: string,
    params?: (string | number | null)[]
  ): Promise<{ rows: Record<string, unknown>[] }>;
  rejectIndexInsert(): Promise<void>;
  allowIndexInsert(): Promise<void>;
}) {
  const { core, credentials, query } = input;
  const scope = { tenantId: newEntityId(), userId: newEntityId() };
  const ownerId = newEntityId();
  const make = async () => {
    const connectionId = newEntityId();
    const key = credentialKey('connection', connectionId);
    const payload = {
      connectionId,
      connectorId: 'http-request',
      ownerId,
      visibility: 'personal',
      accountLabel: 'Historical service',
      grantedOperations: ['get'],
      status: 'active',
      connectedAt: '2026-10-20T00:00:00.000Z',
      credentialRevision: 3,
      credential: {
        kind: 'bearer',
        audience: 'https://service.example',
        token: 'isolated-original-secret'
      }
    };
    await credentials.modifyRecord(scope.tenantId, key, () => payload);
    return { connectionId, key, payload };
  };
  const source = async (id: string) =>
    (
      await query(
        "SELECT sealed_payload FROM credential_records WHERE tenant_id=? AND scope='connection' AND record_id=?",
        [scope.tenantId, id]
      )
    ).rows[0]?.sealed_payload;
  const archived = async (id: string) =>
    (await query('SELECT * FROM connection_legacy_migrations WHERE connection_id=?', [id])).rows;
  const old = await make();
  const sealed = await source(old.connectionId);
  const plan = (connectionId: string) => ({
    connection: {
      ...scope,
      connectionId,
      providerId: 'http-request',
      providerAppId: null,
      externalAccountId: null,
      authMethod: 'secret-input',
      grantedScopes: [],
      enabledOperations: ['get'],
      status: 'reauth_required' as const,
      credentialRevision: 3,
      expiresAt: null
    },
    owner: { kind: 'local-owner' as const, id: ownerId },
    accountLabel: 'Historical service',
    sourceStatus: 'active' as const,
    connectedAt: '2026-10-20T00:00:00.000Z'
  });
  const migrated = await core.migrateLegacyConnection(
    { ...scope, connectionId: old.connectionId },
    async (reader) => {
      expect(await credentials.readRecord(scope.tenantId, old.key, reader)).toEqual(old.payload);
      return plan(old.connectionId);
    }
  );
  expect(migrated).toMatchObject({
    connectionId: old.connectionId,
    status: 'reauth_required',
    credentialRevision: 3,
    providerAppId: null,
    externalAccountId: null,
    grantedScopes: [],
    enabledOperations: ['get']
  });
  expect(await source(old.connectionId)).toBe(sealed);
  expect(await credentials.readRecord(scope.tenantId, old.key)).toEqual(old.payload);
  const receipts = await archived(old.connectionId);
  expect(receipts).toHaveLength(1);
  expect(receipts[0]).toMatchObject({
    connection_id: old.connectionId,
    tenant_id: scope.tenantId,
    user_id: scope.userId,
    owner_kind: 'local-owner',
    owner_id: ownerId,
    source_sealed_payload: sealed,
    account_label: 'Historical service',
    source_status: 'active',
    source_credential_revision: 3
  });
  expect(String(receipts[0]!.migration_id)).toMatch(
    /^[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/
  );
  expect(JSON.stringify(receipts)).not.toContain('isolated-original-secret');
  await expect(
    core.migrateLegacyConnection({ ...scope, connectionId: old.connectionId }, async () => {
      throw new Error('Idempotent migration must not reinterpret changed credentials');
    })
  ).resolves.toMatchObject({ connectionId: old.connectionId });
  await expect(
    core.migrateLegacyConnection(
      { ...scope, userId: newEntityId(), connectionId: old.connectionId },
      async () => plan(old.connectionId)
    )
  ).rejects.toThrow();
  expect(await archived(old.connectionId)).toHaveLength(1);

  const cancelled = await make();
  await expect(
    core.migrateLegacyConnection({ ...scope, connectionId: cancelled.connectionId }, async () => {
      throw new Error('ownership_not_proven');
    })
  ).rejects.toThrow('ownership_not_proven');
  expect(await core.connectionOf(cancelled.connectionId)).toBeNull();
  expect(await archived(cancelled.connectionId)).toHaveLength(0);

  const failed = await make();
  const original = await source(failed.connectionId);
  await input.rejectIndexInsert();
  try {
    await expect(
      core.migrateLegacyConnection({ ...scope, connectionId: failed.connectionId }, async () =>
        plan(failed.connectionId)
      )
    ).rejects.toThrow();
  } finally {
    await input.allowIndexInsert();
  }
  expect(await core.connectionOf(failed.connectionId)).toBeNull();
  expect(await archived(failed.connectionId)).toHaveLength(0);
  expect(await source(failed.connectionId)).toBe(original);
  await core.migrateLegacyConnection({ ...scope, connectionId: failed.connectionId }, async () =>
    plan(failed.connectionId)
  );

  const invalid = await make();
  await expect(
    core.migrateLegacyConnection({ ...scope, connectionId: invalid.connectionId }, async () => ({
      ...plan(invalid.connectionId),
      connection: { ...plan(invalid.connectionId).connection, status: 'active' as const }
    }))
  ).rejects.toThrow();
  expect(await archived(invalid.connectionId)).toHaveLength(0);
  expect(await core.connectionOf(invalid.connectionId)).toBeNull();
  const foreignApp = await core.saveApp({
    providerId: 'http-request',
    appType: 'personal',
    clientType: 'public',
    clientId: 'isolated-foreign-app',
    redirectUris: [],
    tenantId: scope.tenantId,
    owner: { kind: 'local-owner', id: newEntityId() }
  });
  const wrongApp = await make();
  await expect(
    core.migrateLegacyConnection({ ...scope, connectionId: wrongApp.connectionId }, async () => ({
      ...plan(wrongApp.connectionId),
      connection: { ...plan(wrongApp.connectionId).connection, providerAppId: foreignApp.appId }
    }))
  ).rejects.toThrow();
  expect(await archived(wrongApp.connectionId)).toHaveLength(0);
  const ownApp = await core.saveApp({
    providerId: 'http-request',
    appType: 'personal',
    clientType: 'public',
    clientId: 'isolated-owned-app',
    redirectUris: [],
    tenantId: scope.tenantId,
    owner: { kind: 'local-owner', id: ownerId }
  });
  const ownApplicationConnection = await make();
  await expect(
    core.migrateLegacyConnection(
      { ...scope, connectionId: ownApplicationConnection.connectionId },
      async () => ({
        ...plan(ownApplicationConnection.connectionId),
        connection: {
          ...plan(ownApplicationConnection.connectionId).connection,
          providerAppId: ownApp.appId
        }
      })
    )
  ).resolves.toMatchObject({
    providerAppId: ownApp.appId,
    externalAccountId: null,
    status: 'reauth_required'
  });
  const missingApp = await make();
  await expect(
    core.migrateLegacyConnection({ ...scope, connectionId: missingApp.connectionId }, async () => ({
      ...plan(missingApp.connectionId),
      connection: { ...plan(missingApp.connectionId).connection, authMethod: 'oauth-pkce' }
    }))
  ).rejects.toThrow();
  expect(await archived(missingApp.connectionId)).toHaveLength(0);

  const revoked = await make();
  await credentials.modifyRecord(scope.tenantId, revoked.key, () => ({
    ...revoked.payload,
    status: 'revoked',
    credential: null
  }));
  await expect(
    core.migrateLegacyConnection({ ...scope, connectionId: revoked.connectionId }, async () => ({
      ...plan(revoked.connectionId),
      sourceStatus: 'revoked',
      connection: { ...plan(revoked.connectionId).connection, status: 'revoked' }
    }))
  ).resolves.toMatchObject({ status: 'revoked', credentialRevision: 3, grantedScopes: [] });
  expect((await archived(revoked.connectionId))[0]?.source_status).toBe('revoked');

  const concurrent = await make();
  let prepared = 0;
  const results = await Promise.all(
    [0, 1].map(() =>
      core.migrateLegacyConnection(
        {
          ...scope,
          connectionId: concurrent.connectionId
        },
        async () => {
          prepared += 1;
          return plan(concurrent.connectionId);
        }
      )
    )
  );
  expect(results.map((result) => result.connectionId)).toEqual([
    concurrent.connectionId,
    concurrent.connectionId
  ]);
  expect(prepared).toBe(1);
  expect(await archived(concurrent.connectionId)).toHaveLength(1);

  const queued = await make();
  const queuedOriginal = await source(queued.connectionId);
  let entered!: () => void, release!: () => void;
  const preparationStarted = new Promise<void>((resolve) => {
    entered = resolve;
  });
  const continueMigration = new Promise<void>((resolve) => {
    release = resolve;
  });
  const migration = core.migrateLegacyConnection(
    { ...scope, connectionId: queued.connectionId },
    async () => {
      entered();
      await continueMigration;
      return plan(queued.connectionId);
    }
  );
  await Promise.race([
    preparationStarted,
    migration.then(() => {
      throw new Error('preparation_not_called');
    })
  ]);
  const legacy = new ConnectionsService({
    store: credentials,
    coreStore: core,
    resolveOwnerId: async () => ownerId
  });
  try {
    const lateWrite = legacy.disconnect(scope.tenantId, scope.userId, queued.connectionId);
    release();
    const [migratedResult, writerResult] = await Promise.allSettled([migration, lateWrite]);
    expect(
      migratedResult.status === 'fulfilled' ? 'fulfilled' : String(migratedResult.reason)
    ).toBe('fulfilled');
    expect(writerResult).toMatchObject({
      status: 'rejected',
      reason: { code: 'connector_operation_updated' }
    });
    expect(await source(queued.connectionId)).toBe(queuedOriginal);
    expect((await archived(queued.connectionId))[0]?.source_sealed_payload).toBe(queuedOriginal);
  } finally {
    release();
    legacy.close();
  }
  return { scope, ownerId, connectionId: old.connectionId, originalSealed: sealed };
}
