import { mkdtemp, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { afterEach, expect, it, vi } from 'vitest';
import { Context } from '@keeco/cordis';
import { newEntityId } from '@keeco/ids';
import { SqliteDatabase, sqliteEngine } from '@keeco/storage';
import { credentialKey } from '@keeco/credentials';
import { SecretsBox, generateMasterKey } from '@keeco/secrets';
import {
  ConnectionAuthService,
  ConnectorRegistry,
  EgressService,
  SqlConnectionCoreStore,
  openSqliteConnectionCoreStore,
  createSecretInputAuthMethod,
  createDeviceCodeAuthMethod,
  type ProviderDefinition
} from '@keeco/connections';
import type { Principal, HostFacts } from '@keeco/contracts';
import { httpRequestProviderDefinition } from './helpers/http-request-connector.js';
import { openSqliteCredentialStore } from './helpers/local-stores.js';

const cleanup: (() => Promise<unknown>)[] = [];
afterEach(async () => {
  for (const close of cleanup.splice(0).reverse()) await close();
});
const hostFacts: HostFacts = {
  profile: 'desktop',
  platform: 'darwin',
  arch: 'arm64',
  publicIngress: false,
  loopbackCallback: true,
  keystore: 'keychain',
  clis: {}
};
async function fixture() {
  const root = await mkdtemp(join(tmpdir(), 'keeco-app-less-'));
  cleanup.push(() => rm(root, { recursive: true, force: true }));
  const database = await SqliteDatabase.open(join(root, 'owner.sqlite'));
  cleanup.push(() => database.close());
  const core = await openSqliteConnectionCoreStore(database);
  const masterKey = generateMasterKey();
  const credentials = await openSqliteCredentialStore(database, new SecretsBox({ masterKey }));
  const context = new Context();
  cleanup.push(() => context.fiber.dispose());
  const registry = new ConnectorRegistry();
  const withdraw = registry.provider(httpRequestProviderDefinition());
  registry.authMethod(createSecretInputAuthMethod());
  registry.authMethod(createDeviceCodeAuthMethod());
  const auth = new ConnectionAuthService({
    registry,
    store: core,
    credentials,
    hostFacts,
    egress: new EgressService(context)
  });
  cleanup.push(() => auth.close());
  const scope = { tenantId: newEntityId(), userId: newEntityId() };
  const principal: Extract<Principal, { kind: 'local-owner' }> = {
    kind: 'local-owner',
    ownerId: newEntityId(),
    deviceId: newEntityId(),
    scope,
    proof: { kind: 'loopback', channel: 'loopback', verifiedAt: new Date().toISOString() }
  };
  const input = {
    scope,
    principal,
    initiatorKind: 'local-owner',
    providerId: 'http-request',
    requestedScopes: ['http.request']
  };
  const complete = async (
    attemptId: string,
    token = 'isolated-secret-token',
    audience = 'https://service.example/path'
  ) => auth.continue(attemptId, scope, { kind: 'secrets', values: { token, audience } });
  return {
    root,
    masterKey,
    context,
    withdraw,
    database,
    core,
    credentials,
    auth,
    registry,
    scope,
    input,
    complete
  };
}

it('connects an HTTP token and service address without inventing an OAuth application or external account', async () => {
  const f = await fixture();
  const start = await f.auth.begin(f.input);
  expect(start.step).toEqual({
    kind: 'secret-form',
    fields: [
      { name: 'audience', label: '服务地址', secret: false },
      { name: 'token', label: '访问令牌', secret: true }
    ]
  });
  expect((await f.core.attemptOf(start.attemptId))?.providerAppId).toBeNull();
  const completed = await f.complete(start.attemptId);
  expect(completed.completed).toBe(true);
  if (!completed.completed) throw new Error('Expected completion');
  expect(completed.connection).toMatchObject({
    appId: null,
    externalAccountId: null,
    grantedScopes: ['http.request'],
    credentialRevision: 1
  });
  const id = completed.connection.connectionId;
  expect(await f.credentials.readRecord(f.scope.tenantId, credentialKey('connection', id))).toEqual(
    { kind: 'bearer', token: 'isolated-secret-token', audience: 'https://service.example' }
  );
  for (const table of ['connection_provider_apps', 'connection_external_accounts'])
    expect((await f.database.query(`SELECT id FROM ${table}`)).rows).toEqual([]);
  const renewed = await f.auth.begin({ ...f.input, connectionId: id });
  expect(await f.complete(renewed.attemptId, 'rotated-secret')).toMatchObject({
    completed: true,
    connection: { connectionId: id, credentialRevision: 2 }
  });
});

it('allows secret rotation but rejects a changed server before credential verification', async () => {
  const f = await fixture();
  const hooks = f.registry.providerOf(f.input.providerId)!.hooks;
  hooks.sameSecretAccount = (stored, submitted) =>
    (stored as { audience: string }).audience === submitted['audience'];
  const buildCredential = vi.spyOn(hooks, 'buildCredential');
  const first = await f.complete((await f.auth.begin(f.input)).attemptId);
  if (!first.completed) throw new Error('Expected completion');
  const connectionId = first.connection.connectionId;
  const renew = async (token: string, audience: string) =>
    f.complete((await f.auth.begin({ ...f.input, connectionId })).attemptId, token, audience);
  expect((await renew('rotated-secret', 'https://service.example')).completed).toBe(true);
  await expect(renew('replacement-secret', 'https://other.example')).rejects.toMatchObject({
    code: 'connection_conflict'
  });
  expect(buildCredential).toHaveBeenCalledTimes(2);
  expect(
    await f.credentials.readRecord(f.scope.tenantId, credentialKey('connection', connectionId))
  ).toMatchObject({ token: 'rotated-secret', audience: 'https://service.example' });
});

it('keeps the original credential when revocation wins app-less reauthorization', async () => {
  const f = await fixture();
  const first = await f.complete((await f.auth.begin(f.input)).attemptId);
  if (!first.completed) throw new Error('Expected completion');
  const id = first.connection.connectionId;
  const next = await f.auth.begin({ ...f.input, connectionId: id });
  await f.core.beginRevocation(id);
  await expect(f.complete(next.attemptId, 'late-token')).rejects.toMatchObject({
    code: 'connection_conflict'
  });
  expect(
    await f.credentials.readRecord(f.scope.tenantId, credentialKey('connection', id))
  ).toMatchObject({ token: 'isolated-secret-token' });
  expect(await f.core.connectionOf(id)).toMatchObject({
    status: 'revoke_pending',
    credentialRevision: 1
  });
});

it('refuses another auth method, explicit unknown apps and foreign connection reauthorization', async () => {
  const f = await fixture();
  await expect(f.auth.begin({ ...f.input, authMethod: 'device-code' })).rejects.toMatchObject({
    code: 'auth_method_unavailable'
  });
  await expect(f.auth.begin({ ...f.input, appId: newEntityId() })).rejects.toMatchObject({
    code: 'app_missing'
  });
  const first = await f.complete((await f.auth.begin(f.input)).attemptId);
  if (!first.completed) throw new Error('Expected completion');
  const foreignScope = { ...f.scope, userId: newEntityId() };
  await expect(
    f.auth.begin({
      ...f.input,
      scope: foreignScope,
      principal: { ...f.input.principal, scope: foreignScope },
      connectionId: first.connection.connectionId
    })
  ).rejects.toMatchObject({ code: 'connection_conflict' });
});

it.each(['http://service.example', 'https://127.0.0.1', 'https://user:password@service.example'])(
  'does not publish an invalid HTTP audience %s',
  async (audience) => {
    const f = await fixture();
    await expect(
      f.complete((await f.auth.begin(f.input)).attemptId, 'isolated-secret', audience)
    ).rejects.toMatchObject({ code: 'account_info_failed' });
    expect(await f.core.listConnections(f.scope.tenantId, f.scope.userId)).toEqual([]);
  }
);

it('keeps application requirements for providers that did not explicitly opt out', async () => {
  const f = await fixture();
  const definition: ProviderDefinition = {
    ...httpRequestProviderDefinition(),
    id: 'requires-app',
    applicationRequired: true
  };
  f.registry.provider(definition);
  await expect(f.auth.begin({ ...f.input, providerId: 'requires-app' })).rejects.toMatchObject({
    code: 'app_missing'
  });
});

it('does not merge independent token connections and retains a real historical application on reauthorization', async () => {
  const f = await fixture();
  const first = await f.complete((await f.auth.begin(f.input)).attemptId);
  const second = await f.complete((await f.auth.begin(f.input)).attemptId);
  if (!first.completed || !second.completed) throw new Error('Expected completion');
  expect(first.connection.connectionId).not.toBe(second.connection.connectionId);
  const app = await f.auth.saveAppFor(f.input.principal, {
    providerId: 'http-request',
    appType: 'personal',
    clientType: 'public',
    clientId: 'historical-application',
    redirectUris: []
  });
  const bound = await f.complete((await f.auth.begin({ ...f.input, appId: app.appId })).attemptId);
  if (!bound.completed) throw new Error('Expected completion');
  expect(bound.connection.appId).toBe(app.appId);
  expect(bound.connection.externalAccountId).not.toBeNull();
  const externalAccounts = (await f.database.query('SELECT * FROM connection_external_accounts'))
    .rows;
  const renewed = await f.auth.begin({ ...f.input, connectionId: bound.connection.connectionId });
  expect((await f.core.attemptOf(renewed.attemptId))?.providerAppId).toBe(app.appId);
  expect(await f.complete(renewed.attemptId, 'renewed-historical-token')).toMatchObject({
    completed: true,
    connection: {
      connectionId: bound.connection.connectionId,
      appId: app.appId,
      externalAccountId: bound.connection.externalAccountId,
      credentialRevision: 2
    }
  });
  expect((await f.database.query('SELECT * FROM connection_external_accounts')).rows).toEqual(
    externalAccounts
  );
  await expect(
    f.auth.begin({ ...f.input, connectionId: first.connection.connectionId, appId: app.appId })
  ).rejects.toMatchObject({ code: 'connection_conflict' });
});

it('does not finish an app-less attempt after the provider starts requiring an application', async () => {
  const f = await fixture();
  const started = await f.auth.begin(f.input);
  f.withdraw();
  f.registry.provider({ ...httpRequestProviderDefinition(), applicationRequired: true });
  await expect(f.complete(started.attemptId)).rejects.toMatchObject({ code: 'app_missing' });
  expect(await f.core.listConnections(f.scope.tenantId, f.scope.userId)).toEqual([]);
});

it('restores the same app-less attempt after the SQLite database and auth service are reopened', async () => {
  const f = await fixture();
  const started = await f.auth.begin(f.input);
  await f.auth.close();
  await f.database.close();
  const reopened = await SqliteDatabase.open(join(f.root, 'owner.sqlite'));
  cleanup.push(() => reopened.close());
  const core = new SqlConnectionCoreStore(sqliteEngine(reopened));
  const credentials = await openSqliteCredentialStore(
    reopened,
    new SecretsBox({ masterKey: f.masterKey })
  );
  const context = new Context();
  cleanup.push(() => context.fiber.dispose());
  const service = new ConnectionAuthService({
    registry: f.registry,
    store: core,
    credentials,
    hostFacts,
    egress: new EgressService(context)
  });
  cleanup.push(() => service.close());
  expect(await service.view(started.attemptId, f.scope)).toMatchObject({
    attemptId: started.attemptId,
    appId: null,
    status: 'pending',
    step: { kind: 'secret-form' }
  });
  const completed = await service.continue(started.attemptId, f.scope, {
    kind: 'secrets',
    values: {
      audience: 'https://service.example',
      token: 'reopened-secret',
      clientSecret: 'undeclared-input'
    }
  });
  if (!completed.completed) throw new Error('Expected completion');
  expect(
    await credentials.readRecord(
      f.scope.tenantId,
      credentialKey('connection', completed.connection.connectionId)
    )
  ).toEqual({ kind: 'bearer', token: 'reopened-secret', audience: 'https://service.example' });
});
