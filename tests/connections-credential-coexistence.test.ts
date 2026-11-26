import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import Fastify from 'fastify';
import { afterEach, expect, it } from 'vitest';
import { Context } from '@keeco/cordis';
import { newEntityId } from '@keeco/ids';
import { SqliteDatabase } from '@keeco/storage';
import {
  SqliteCredentialStore,
  credentialKey,
  type CredentialMutationReader
} from '@keeco/credentials';
import { SecretsBox, generateMasterKey } from '@keeco/secrets';
import type { Principal, Decision } from '@keeco/contracts';
import {
  ConnectionsHost,
  EgressService,
  SqliteConnectionCoreStore,
  createInMemoryTestConnector,
  createHttpRequestConnector,
  createSecretInputAuthMethod
} from '@keeco/connections';
import {
  httpRequestProviderDefinition,
  httpRequestConnectorDefinition
} from './helpers/http-request-connector.js';
import { registerConnectionsV1Routes } from '../apps/api/src/connections-v1.js';

// Real encrypted SQLite, native authentication, legacy inventory and HTTP route.
// No model or provider calls; the old adapter only creates an isolated grant record.
const cleanup: (() => Promise<unknown>)[] = [];
afterEach(async () => {
  for (const close of cleanup.splice(0).reverse()) await close();
});

async function fixture() {
  const root = await mkdtemp(join(tmpdir(), 'keeco-connection-coexistence-'));
  cleanup.push(() => rm(root, { recursive: true, force: true }));
  const db = await SqliteDatabase.open(join(root, 'isolated.sqlite'));
  cleanup.push(() => db.close());
  const core = new SqliteConnectionCoreStore(db);
  await core.migrate();
  const credentials = await SqliteCredentialStore.open(
    db,
    new SecretsBox({ masterKey: generateMasterKey() })
  );
  const context = new Context();
  cleanup.push(() => context.fiber.dispose());
  const scope = { tenantId: newEntityId(), userId: newEntityId() };
  const ownerId = newEntityId();
  const state = {
    onResolve: async () => {},
    denyManagement: false,
    identityAvailable: true,
    currentOwnerId: ownerId
  };
  const legacyOwners = new Map<string, string>();
  const adapter = createInMemoryTestConnector();
  const principal: Principal = {
    kind: 'local-owner',
    ownerId,
    deviceId: newEntityId(),
    scope,
    proof: { kind: 'loopback', channel: 'loopback', verifiedAt: new Date().toISOString() }
  };
  const host = new ConnectionsHost(context, {
    store: credentials,
    coreStore: core,
    legacyOwner: (id) => legacyOwners.get(id) ?? null,
    resolveOwnerId: async () => {
      await state.onResolve();
      return state.identityAvailable ? state.currentOwnerId : null;
    },
    adapters: [adapter.adapter],
    egress: new EgressService(context),
    hostFacts: {
      profile: 'desktop',
      platform: 'darwin',
      arch: 'arm64',
      publicIngress: false,
      loopbackCallback: true,
      keystore: 'keychain',
      clis: {}
    },
    authorization: {
      authorize: async (): Promise<Decision> =>
        state.denyManagement
          ? {
              effect: 'deny',
              decisionId: newEntityId(),
              reason: 'isolated_policy_denied'
            }
          : {
              effect: 'allow',
              decisionId: newEntityId(),
              policyVersion: 'isolated',
              obligations: [],
              expiresAt: null
            }
    }
  });
  const removeProvider = host.registry.provider(httpRequestProviderDefinition());
  host.registry.connector(httpRequestConnectorDefinition());
  host.registry.authMethod(createSecretInputAuthMethod());
  const legacy = await host.service.connect({
    ...scope,
    connectorId: 'test-service',
    visibility: 'personal',
    account: { accountLabel: 'Historical service' }
  });
  const native = async (audience = 'https://service.example') => {
    const started = await host.auth!.begin({
      providerId: 'http-request',
      scope,
      principal,
      initiatorKind: 'local-owner',
      requestedScopes: ['http.request']
    });
    const completed = await host.auth!.continue(started.attemptId, scope, {
      kind: 'secrets',
      values: { audience, token: 'isolated-native-secret' }
    });
    if (!completed.completed) throw new Error('Expected native connection');
    return completed.connection;
  };
  const app = Fastify();
  cleanup.push(() => app.close());
  registerConnectionsV1Routes(app, {
    connections: host,
    principalOf: () => principal,
    legacyList: async () =>
      (await host.service.listServices(scope.tenantId, scope.userId)).map((row) => ({ ...row }))
  });
  return {
    core,
    credentials,
    host,
    scope,
    legacy,
    native,
    app,
    state,
    adapter,
    db,
    ownerId,
    removeProvider,
    principal,
    legacyOwners
  };
}

async function legacyHttpFixture() {
  const f = await fixture();
  const remove = f.host.service.registerAdapter(createHttpRequestConnector());
  const legacy = await f.host.service.connect({
    ...f.scope,
    connectorId: 'http-request',
    visibility: 'personal',
    account: {
      accountLabel: 'Existing HTTP service',
      operations: ['get'],
      accessToken: 'isolated-legacy-http-token',
      audience: 'https://service.example'
    }
  });
  remove();
  const ciphertext = async () =>
    (
      await f.db.query(
        "SELECT sealed_payload FROM credential_records WHERE tenant_id=? AND scope='connection' AND record_id=?",
        [f.scope.tenantId, legacy.connectionId]
      )
    ).rows[0]?.['sealed_payload'];
  const migrate = () =>
    f.app.inject({ method: 'POST', url: `/api/v1/connections/${legacy.connectionId}/migrate` });
  return { ...f, oldHttp: legacy, ciphertext, migrate };
}

it('persists canonical non-secret HTTP labels for inventory and connection choice without reading credentials during preparation', async () => {
  const f = await fixture();
  const first = await f.native('https://service-a.example/path?key=never-display');
  const second = await f.native('https://service-b.example');
  expect(await f.core.connectionOf(first.connectionId)).toMatchObject({
    displayLabel: 'https://service-a.example'
  });
  expect((await f.app.inject({ url: '/api/v1/connections' })).json().connections).toEqual(
    expect.arrayContaining([
      expect.objectContaining({
        connectionId: first.connectionId,
        displayLabel: 'https://service-a.example'
      }),
      expect.objectContaining({
        connectionId: second.connectionId,
        displayLabel: 'https://service-b.example'
      })
    ])
  );
  const read = f.credentials.readRecord;
  f.credentials.readRecord = async () => {
    throw new Error('Preparation must not read secrets');
  };
  try {
    const prepared = await f.host.invocation!.prepare({
      principal: f.principal,
      connectorId: 'http-request',
      operationId: 'get',
      operationVersion: '2.0.0'
    });
    expect(prepared).toMatchObject({
      kind: 'required',
      requirement: {
        candidates: [
          { connectionId: first.connectionId, label: 'https://service-a.example' },
          { connectionId: second.connectionId, label: 'https://service-b.example' }
        ]
      }
    });
    expect(JSON.stringify(prepared)).not.toContain('never-display');
    await f.core.updateConnection(first.connectionId, { status: 'reauth_required' });
    expect(
      await f.host.invocation!.prepare({
        principal: f.principal,
        connectorId: 'http-request',
        operationId: 'get',
        connectionId: first.connectionId
      })
    ).toMatchObject({
      kind: 'required',
      requirement: {
        candidates: [{ connectionId: first.connectionId, label: 'https://service-a.example' }]
      }
    });
  } finally {
    f.credentials.readRecord = read;
  }
});

it('explicitly migrates a historical HTTP connection through its host and route, retaining ciphertext and ID until reauthorization', async () => {
  const f = await legacyHttpFixture();
  const before = await f.ciphertext();
  const response = await f.migrate();
  expect(response.statusCode).toBe(200);
  const id = f.oldHttp.connectionId;
  expect(response.json()).toMatchObject({
    connection: { connectionId: id, status: 'reauth_required' }
  });
  expect(response.body).not.toContain('isolated-legacy-http-token');
  expect(await f.core.connectionOf(id)).toMatchObject({
    providerId: 'http-request',
    displayLabel: 'Existing HTTP service',
    providerAppId: null,
    externalAccountId: null,
    enabledOperations: ['get'],
    grantedScopes: [],
    credentialRevision: 1
  });
  expect(await f.ciphertext()).toBe(before);
  expect(
    (
      await f.db.query(
        'SELECT source_sealed_payload,owner_id,account_label FROM connection_legacy_migrations WHERE connection_id=?',
        [id]
      )
    ).rows
  ).toEqual([
    { source_sealed_payload: before, owner_id: f.ownerId, account_label: 'Existing HTTP service' }
  ]);
  expect((await f.migrate()).statusCode).toBe(200);
  const begin = await f.app.inject({
    method: 'POST',
    url: '/api/v1/connections/attempts',
    payload: { providerId: 'http-request', connectionId: id, requestedScopes: ['http.request'] }
  });
  expect(begin.statusCode).toBe(200);
  const complete = await f.app.inject({
    method: 'POST',
    url: `/api/v1/connections/attempts/${begin.json().attemptId}/continue`,
    payload: {
      kind: 'secrets',
      values: { token: 'isolated-reauthorized-token', audience: 'https://service.example' }
    }
  });
  expect(complete.statusCode).toBe(200);
  expect(await f.core.connectionOf(id)).toMatchObject({
    status: 'active',
    credentialRevision: 2,
    enabledOperations: ['get']
  });
  expect((await f.migrate()).statusCode).toBe(200);
  expect(
    (
      await f.db.query(
        'SELECT source_sealed_payload FROM connection_legacy_migrations WHERE connection_id=?',
        [id]
      )
    ).rows[0]?.['source_sealed_payload']
  ).toBe(before);
});

it('does not transfer an existing migration receipt to a different owner of the same internal scope', async () => {
  const f = await legacyHttpFixture();
  expect((await f.migrate()).statusCode).toBe(200);
  f.state.currentOwnerId = newEntityId();
  await expect(
    f.host.legacyMigration!.migrate(
      { ...f.principal, ownerId: f.state.currentOwnerId } as Principal,
      f.oldHttp.connectionId
    )
  ).rejects.toMatchObject({ code: 'migration_conflict', status: 409 });
  expect((await f.db.query('SELECT owner_id FROM connection_legacy_migrations')).rows).toEqual([
    { owner_id: f.ownerId }
  ]);
});

it('rechecks owner identity after acquiring the credential migration lock', async () => {
  const f = await legacyHttpFixture();
  let reads = 0;
  f.state.onResolve = async () => {
    if (++reads === 2) f.state.identityAvailable = false;
  };
  expect((await f.migrate()).statusCode).toBe(403);
  expect(await f.core.connectionOf(f.oldHttp.connectionId)).toBeNull();
});

it('uses only the trusted legacy account mapping and preserves revocation when importing a local owner record', async () => {
  const f = await legacyHttpFixture();
  const oldAccount = newEntityId();
  await f.credentials.modifyRecord(
    f.scope.tenantId,
    credentialKey('connection', f.oldHttp.connectionId),
    (value) => {
      const { ownerId: _owner, ...record } = value as Record<string, unknown>;
      return { ...record, ownerAccountId: oldAccount, status: 'revoked' };
    }
  );
  const before = await f.ciphertext();
  expect((await f.migrate()).statusCode).toBe(403);
  f.legacyOwners.set(oldAccount, f.ownerId);
  expect((await f.migrate()).statusCode).toBe(200);
  expect(await f.core.connectionOf(f.oldHttp.connectionId)).toMatchObject({
    status: 'revoked',
    grantedScopes: []
  });
  expect(await f.ciphertext()).toBe(before);
});

it('rejects request-supplied migration ownership and mapping inputs', async () => {
  const f = await legacyHttpFixture();
  const response = await f.app.inject({
    method: 'POST',
    url: `/api/v1/connections/${f.oldHttp.connectionId}/migrate`,
    payload: { ownerId: f.ownerId, enabledOperations: ['post'] }
  });
  expect(response.statusCode).toBe(400);
  expect(await f.core.connectionOf(f.oldHttp.connectionId)).toBeNull();
});

it('reports a missing historical record without telling the user to retry an unavailable service', async () => {
  const f = await fixture();
  const response = await f.app.inject({
    method: 'POST',
    url: `/api/v1/connections/${newEntityId()}/migrate`
  });
  expect(response.statusCode).toBe(404);
  expect(response.json()).toMatchObject({ error: { code: 'migration_not_found' } });
});

it.each([
  'wrong-owner',
  'organization',
  'unsupported-provider',
  'unsupported-operation',
  'mismatched-id',
  'policy-denied',
  'identity-gone',
  'provider-gone'
] as const)(
  'refuses historical migration for %s without taking over the old record',
  async (boundary) => {
    const f = await legacyHttpFixture();
    const key = credentialKey('connection', f.oldHttp.connectionId);
    const patch: Record<string, unknown> =
      boundary === 'wrong-owner'
        ? { ownerId: newEntityId() }
        : boundary === 'organization'
          ? { visibility: 'organization' }
          : boundary === 'unsupported-provider'
            ? { connectorId: 'github' }
            : boundary === 'unsupported-operation'
              ? { grantedOperations: ['delete'] }
              : boundary === 'mismatched-id'
                ? { connectionId: newEntityId() }
                : {};
    await f.credentials.modifyRecord(f.scope.tenantId, key, (record) => ({
      ...(record as Record<string, unknown>),
      ...patch
    }));
    if (boundary === 'policy-denied') f.state.denyManagement = true;
    if (boundary === 'identity-gone') f.state.identityAvailable = false;
    if (boundary === 'provider-gone') f.removeProvider();
    const before = await f.ciphertext();
    const response = await f.migrate();
    expect(response.statusCode).toBe(
      ['policy-denied', 'identity-gone', 'wrong-owner'].includes(boundary) ? 403 : 409
    );
    expect(await f.core.connectionOf(f.oldHttp.connectionId)).toBeNull();
    expect(
      (await f.db.query('SELECT connection_id FROM connection_legacy_migrations')).rows
    ).toEqual([]);
    expect(await f.ciphertext()).toBe(before);
  }
);

async function adoptLegacy(f: Awaited<ReturnType<typeof fixture>>) {
  await f.core.insertConnection({
    connectionId: f.legacy.connectionId,
    ...f.scope,
    providerId: 'test-service',
    providerAppId: null,
    externalAccountId: null,
    authMethod: 'secret-input',
    grantedScopes: [],
    enabledOperations: ['echo'],
    status: 'reauth_required',
    credentialRevision: 1,
    expiresAt: null
  });
}

it('reauthorizes an app-less connection through HTTP without replacing its ID or operation grants', async () => {
  const f = await fixture();
  const current = await f.native();
  await f.core.updateConnection(current.connectionId, {
    status: 'reauth_required',
    enabledOperations: ['get']
  });
  const begin = await f.app.inject({
    method: 'POST',
    url: '/api/v1/connections/attempts',
    payload: {
      providerId: 'http-request',
      connectionId: current.connectionId,
      requestedScopes: ['http.request']
    }
  });
  expect(begin.statusCode).toBe(200);
  expect(begin.json()).toMatchObject({ status: 'pending' });
  const completed = await f.app.inject({
    method: 'POST',
    url: `/api/v1/connections/attempts/${begin.json().attemptId}/continue`,
    payload: {
      kind: 'secrets',
      values: { audience: 'https://service.example', token: 'isolated-replacement-secret' }
    }
  });
  expect(completed.statusCode).toBe(200);
  expect(completed.json()).toMatchObject({
    completed: true,
    connection: { connectionId: current.connectionId }
  });
  expect(await f.core.connectionOf(current.connectionId)).toMatchObject({
    providerAppId: null,
    externalAccountId: null,
    credentialRevision: 2,
    status: 'active',
    enabledOperations: ['get'],
    grantedScopes: ['http.request']
  });
  expect(completed.body).not.toContain('isolated-replacement-secret');
});

it('keeps app-less reauthorization behind management policy without changing the credential', async () => {
  const f = await fixture();
  const current = await f.native();
  const key = credentialKey('connection', current.connectionId);
  const before = await f.credentials.readRecord(f.scope.tenantId, key);
  f.state.denyManagement = true;
  const response = await f.app.inject({
    method: 'POST',
    url: '/api/v1/connections/attempts',
    payload: {
      providerId: 'http-request',
      connectionId: current.connectionId,
      requestedScopes: ['http.request']
    }
  });
  expect(response.statusCode).toBe(403);
  expect(response.json()).toMatchObject({
    error: { code: 'authorization_refused', message: 'isolated_policy_denied' }
  });
  expect(await f.credentials.readRecord(f.scope.tenantId, key)).toEqual(before);
  expect(await f.core.connectionOf(current.connectionId)).toMatchObject({ credentialRevision: 1 });
});

it('lists native and historical grants once without rewriting or exposing either credential', async () => {
  const f = await fixture();
  const oldKey = credentialKey('connection', f.legacy.connectionId);
  const oldRecord = await f.credentials.readRecord(f.scope.tenantId, oldKey);
  const current = await f.native();
  expect(await f.host.service.listServices(f.scope.tenantId, f.scope.userId)).toEqual([f.legacy]);
  const response = await f.app.inject({ method: 'GET', url: '/api/v1/connections' });
  expect(response.statusCode).toBe(200);
  const ids = response.json().connections.map((row: { connectionId: string }) => row.connectionId);
  expect(ids.sort()).toEqual([f.legacy.connectionId, current.connectionId].sort());
  expect(response.body).not.toContain('isolated-native-secret');
  expect(response.body).not.toContain('test-token');
  expect(await f.credentials.readRecord(f.scope.tenantId, oldKey)).toEqual(oldRecord);
});

it('returns a retryable inventory error rather than silently hiding malformed historical records', async () => {
  const f = await fixture();
  await f.credentials.modifyRecord(
    f.scope.tenantId,
    credentialKey('connection', newEntityId()),
    () => ({ token: 'unindexed-secret' })
  );
  await expect(f.host.service.listServices(f.scope.tenantId, f.scope.userId)).rejects.toMatchObject(
    { code: 'connector_invalid_input' }
  );
  const response = await f.app.inject({ method: 'GET', url: '/api/v1/connections' });
  expect(response.statusCode).toBe(503);
  expect(response.json()).toMatchObject({ error: { code: 'connections_unavailable' } });
  expect(response.body).not.toContain('unindexed-secret');
  expect(response.json()).not.toHaveProperty('connections');
});

it('does not let an index in another tenant conceal an unindexed record', async () => {
  const f = await fixture();
  const id = newEntityId();
  await f.core.insertConnection({
    connectionId: id,
    tenantId: newEntityId(),
    userId: newEntityId(),
    providerId: 'http-request',
    providerAppId: null,
    externalAccountId: null,
    authMethod: 'secret-input',
    grantedScopes: ['http.request'],
    enabledOperations: [],
    status: 'active',
    credentialRevision: 1,
    expiresAt: null
  });
  await f.credentials.modifyRecord(f.scope.tenantId, credentialKey('connection', id), () => ({
    token: 'unindexed-secret'
  }));
  await expect(f.host.service.listServices(f.scope.tenantId, f.scope.userId)).rejects.toMatchObject(
    { code: 'connector_invalid_input' }
  );
});

it('keeps another user native credential out of the legacy inventory and current user response', async () => {
  const f = await fixture();
  const id = newEntityId();
  await f.core.insertConnection({
    connectionId: id,
    tenantId: f.scope.tenantId,
    userId: newEntityId(),
    providerId: 'http-request',
    providerAppId: null,
    externalAccountId: null,
    authMethod: 'secret-input',
    grantedScopes: ['http.request'],
    enabledOperations: [],
    status: 'active',
    credentialRevision: 1,
    expiresAt: null
  });
  await f.credentials.modifyRecord(f.scope.tenantId, credentialKey('connection', id), () => ({
    token: 'other-user-secret'
  }));
  const response = await f.app.inject({ method: 'GET', url: '/api/v1/connections' });
  expect(response.statusCode).toBe(200);
  expect(response.json().connections).toEqual([f.legacy]);
  expect(response.body).not.toContain('other-user-secret');
});

it('classifies indexed credentials by authority even if their payload resembles a legacy grant', async () => {
  const f = await fixture();
  const current = await f.native();
  const oldRecord = await f.credentials.readRecord(
    f.scope.tenantId,
    credentialKey('connection', f.legacy.connectionId)
  );
  await f.credentials.modifyRecord(
    f.scope.tenantId,
    credentialKey('connection', current.connectionId),
    () => ({ ...(oldRecord as Record<string, unknown>), connectionId: current.connectionId })
  );
  const response = await f.app.inject({ method: 'GET', url: '/api/v1/connections' });
  expect(response.statusCode).toBe(200);
  expect(response.json().connections).toHaveLength(2);
  expect(
    response
      .json()
      .connections.filter(
        (row: { connectionId: string }) => row.connectionId === current.connectionId
      )
  ).toHaveLength(1);
});

it.each([
  'connect',
  'disconnect',
  'refresh',
  'updateCredential',
  'grantOperations',
  'authorizeUse',
  'invoke'
] as const)(
  'refuses legacy %s after the native authority adopts the same ID',
  async (operation) => {
    const f = await fixture();
    const { tenantId, userId } = f.scope;
    const id = f.legacy.connectionId;
    const key = credentialKey('connection', id);
    const before = await f.credentials.readRecord(tenantId, key);
    await adoptLegacy(f);
    const selection = { connectorId: 'test-service', connectionId: id, operations: ['echo'] };
    const service = f.host.service;
    const action = () => {
      switch (operation) {
        case 'connect':
          return service.connect({
            ...f.scope,
            connectorId: 'test-service',
            visibility: 'personal',
            reservedConnectionId: id,
            account: {}
          });
        case 'disconnect':
          return service.disconnect(tenantId, userId, id);
        case 'refresh':
          return service.refresh(tenantId, userId, id);
        case 'updateCredential':
          return service.updateCredential(tenantId, userId, id, {});
        case 'grantOperations':
          return service.grantOperations(tenantId, userId, id, ['echo']);
        case 'authorizeUse':
          return service.authorizeUse(tenantId, userId, selection);
        case 'invoke':
          return service.invoke(tenantId, userId, selection, 'echo', { message: 'do not send' });
      }
    };
    await expect(action()).rejects.toMatchObject({ code: 'connector_operation_updated' });
    expect(await f.credentials.readRecord(tenantId, key)).toEqual(before);
    expect(f.adapter.controller.invokeCount()).toBe(0);
    expect(f.adapter.controller.refreshCount()).toBe(0);
  }
);

it('refuses legacy dispatch when native adoption occurs during the owner check', async () => {
  const f = await fixture();
  f.state.onResolve = async () => {
    f.state.onResolve = async () => {};
    await adoptLegacy(f);
  };
  await expect(
    f.host.service.invoke(
      f.scope.tenantId,
      f.scope.userId,
      {
        connectorId: 'test-service',
        connectionId: f.legacy.connectionId,
        operations: ['echo']
      },
      'echo',
      { message: 'do not send' }
    )
  ).rejects.toMatchObject({ code: 'connector_operation_updated' });
  expect(f.adapter.controller.invokeCount()).toBe(0);
});

it('does not contact the old refresh adapter when adoption occurs during the owner check', async () => {
  const f = await fixture();
  f.state.onResolve = async () => {
    f.state.onResolve = async () => {};
    await adoptLegacy(f);
  };
  await expect(
    f.host.service.refresh(f.scope.tenantId, f.scope.userId, f.legacy.connectionId)
  ).rejects.toMatchObject({ code: 'connector_operation_updated' });
  expect(f.adapter.controller.refreshCount()).toBe(0);
});

it('does not publish a late legacy refresh result over an adopted credential', async () => {
  const f = await fixture();
  const key = credentialKey('connection', f.legacy.connectionId);
  const before = await f.credentials.readRecord(f.scope.tenantId, key);
  const refresh = f.adapter.adapter.refresh.bind(f.adapter.adapter);
  f.adapter.adapter.refresh = async (credential) => {
    const result = await refresh(credential);
    await adoptLegacy(f);
    return result;
  };
  await expect(
    f.host.service.refresh(f.scope.tenantId, f.scope.userId, f.legacy.connectionId)
  ).rejects.toMatchObject({ code: 'connector_operation_updated' });
  expect(await f.credentials.readRecord(f.scope.tenantId, key)).toEqual(before);
  expect((await f.core.connectionOf(f.legacy.connectionId))?.credentialRevision).toBe(1);
});

it('expires the credential mutation reader before it can be reused outside its callback', async () => {
  const f = await fixture();
  let escaped: CredentialMutationReader | undefined;
  await f.credentials.modifyRecord(
    f.scope.tenantId,
    credentialKey('connection', f.legacy.connectionId),
    (_current, reader) => {
      escaped = reader;
      return undefined;
    }
  );
  expect(escaped).toBeDefined();
  await expect(escaped!.query('SELECT 1', [])).rejects.toThrow('credential_mutation_reader_closed');
});
