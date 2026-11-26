import { mkdtemp, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { afterEach, expect, it } from 'vitest';
import { Context } from '@keeco/cordis';
import { newEntityId } from '@keeco/ids';
import { InMemoryRunStore } from '@keeco/agent-runtime';
import { ConnectorToolTarget } from '@keeco/execution-plane';
import { SystemCapabilityCatalog } from '../packages/execution-plane/src/system-capability-catalog.js';
import { SqliteDatabase } from '@keeco/storage';
import { SqliteCredentialStore } from '@keeco/credentials';
import { SecretsBox, generateMasterKey } from '@keeco/secrets';
import {
  ConnectionsHost,
  ConnectionAuthService,
  ConnectionInvocationService,
  ConnectorRegistry,
  connectorToolCapabilities,
  EgressService,
  SqliteConnectionCoreStore,
  createSecretInputAuthMethod
} from '@keeco/connections';
import type { HostFacts, Principal, Decision } from '@keeco/contracts';
import {
  createHttpRequestProviderPlugin,
  httpRequestProviderDefinition,
  httpRequestConnectorDefinition
} from './helpers/http-request-connector.js';

// Real encrypted storage and auth/invocation services, with a controlled host transport/policy port.
// No model or third-party request; this proves the connector's authority and dispatch contract.
const cleanup: (() => Promise<unknown>)[] = [];
afterEach(async () => {
  for (const close of cleanup.splice(0).reverse()) await close();
});
async function fixture(grantedScopes = ['http.request']) {
  const root = await mkdtemp(join(tmpdir(), 'keeco-native-http-'));
  cleanup.push(() => rm(root, { force: true, recursive: true }));
  const database = await SqliteDatabase.open(join(root, 'isolated.sqlite'));
  cleanup.push(() => database.close());
  const core = new SqliteConnectionCoreStore(database);
  await core.migrate();
  const credentials = await SqliteCredentialStore.open(
    database,
    new SecretsBox({ masterKey: generateMasterKey() })
  );
  const context = new Context();
  cleanup.push(() => context.fiber.dispose());
  const egress = new EgressService(context);
  const registry = new ConnectorRegistry();
  const state = { allowed: true, onPrepare: async () => {}, sent: [] as Request[], effects: 0 };
  registry.provider({
    ...httpRequestProviderDefinition(),
    transport: {
      prepare: async () => {
        await state.onPrepare();
        return {
          send: async (request: Request) => {
            state.sent.push(request);
            return new Response('{"accepted":true}', {
              headers: { 'content-type': 'application/json' }
            });
          }
        };
      }
    }
  });
  registry.connector(httpRequestConnectorDefinition());
  registry.authMethod(createSecretInputAuthMethod());
  const hostFacts: HostFacts = {
    profile: 'desktop',
    platform: 'darwin',
    arch: 'arm64',
    publicIngress: false,
    loopbackCallback: true,
    keystore: 'keychain',
    clis: {}
  };
  const scope = { tenantId: newEntityId(), userId: newEntityId() };
  const principal: Principal = {
    kind: 'local-owner',
    ownerId: newEntityId(),
    deviceId: newEntityId(),
    scope,
    proof: { kind: 'loopback', channel: 'loopback', verifiedAt: new Date().toISOString() }
  };
  const auth = new ConnectionAuthService({ registry, store: core, credentials, hostFacts, egress });
  cleanup.push(() => auth.close());
  const started = await auth.begin({
    providerId: 'http-request',
    scope,
    principal,
    initiatorKind: 'local-owner',
    requestedScopes: grantedScopes
  });
  const completed = await auth.continue(started.attemptId, scope, {
    kind: 'secrets',
    values: { token: 'isolated-token', audience: 'https://service.example' }
  });
  if (!completed.completed) throw new Error('Expected connection');
  const connectionId = completed.connection.connectionId;
  const service = new ConnectionInvocationService({
    registry,
    store: core,
    credentials,
    hostFacts,
    egress,
    authorization: {
      authorize: async (): Promise<Decision> =>
        state.allowed
          ? {
              effect: 'allow',
              decisionId: newEntityId(),
              policyVersion: 'isolated',
              expiresAt: null,
              obligations: []
            }
          : {
              effect: 'deny',
              decisionId: newEntityId(),
              reason: 'revoked'
            }
    }
  });
  const invoke = (operationId = 'post', operationVersion = '2.0.0') =>
    service.invoke({
      principal,
      scope,
      connectionId,
      connectorId: 'http-request',
      operationId,
      input: {
        url: 'https://service.example/items',
        ...(operationId === 'post' ? { body: { title: 'item' } } : {})
      },
      call: { runId: newEntityId(), callId: newEntityId(), operationVersion },
      markEffectStarted: () => {
        state.effects += 1;
      }
    });
  return {
    context,
    credentials,
    hostFacts,
    state,
    service,
    principal,
    connectionId,
    invoke,
    core,
    egress
  };
}

it('requires the native operation scope instead of inheriting the legacy bridge empty scope set', async () => {
  const f = await fixture([]);
  expect(
    await f.service.prepare({
      principal: f.principal,
      connectionId: f.connectionId,
      connectorId: 'http-request',
      operationId: 'get'
    })
  ).toMatchObject({
    kind: 'required',
    requirement: {
      reason: 'scope',
      requestedScopes: ['http.request'],
      scopeTitles: { 'http.request': '访问指定服务' }
    }
  });
  await expect(f.invoke('get')).rejects.toMatchObject({ code: 'connection_scope' });
  expect(f.state.sent).toEqual([]);
  expect(f.state.effects).toBe(0);
});

it.each(['get', 'post'])(
  'executes native %s with injected credentials, audit and the correct write boundary',
  async (method) => {
    const f = await fixture();
    expect(await f.invoke(method)).toMatchObject({
      outcome: 'succeeded',
      output: { json: { accepted: true } }
    });
    expect(f.state.sent).toHaveLength(1);
    expect(f.state.sent[0]!.headers.get('authorization')).toBe('Bearer isolated-token');
    expect(f.state.effects).toBe(method === 'post' ? 1 : 0);
    expect(f.egress.auditLog().map((event) => event.outcome)).toEqual(['prepared', 'response']);
    expect(JSON.stringify(f.egress.auditLog())).not.toContain('isolated-token');
  }
);

it('rechecks human owner authorization after transport preparation before a native HTTP write', async () => {
  const f = await fixture();
  f.state.onPrepare = async () => {
    f.state.allowed = false;
  };
  await expect(f.invoke()).rejects.toMatchObject({ code: 'authorization_refused' });
  expect(f.state.sent).toEqual([]);
  expect(f.state.effects).toBe(0);
});

it('honors durable revocation committed during transport preparation', async () => {
  const f = await fixture();
  f.state.onPrepare = async () => {
    await f.core.beginRevocation(f.connectionId);
  };
  await expect(f.invoke()).rejects.toMatchObject({ code: 'connection_reauth' });
  expect(f.state.sent).toEqual([]);
  expect(f.state.effects).toBe(0);
});

it('refuses a historical operation version instead of silently executing the new permission contract', async () => {
  const f = await fixture();
  await expect(f.invoke('post', '1.0.0')).rejects.toMatchObject({
    code: 'connector_operation_updated'
  });
  expect(f.state.sent).toEqual([]);
  expect(f.state.effects).toBe(0);
});

it('mounts one HTTP operation authority that the real session target can describe', async () => {
  const f = await fixture();
  const host = new ConnectionsHost(f.context, {
    store: f.credentials,
    coreStore: f.core,
    egress: f.egress,
    hostFacts: f.hostFacts,
    authorization: {
      authorize: async () => ({
        effect: 'allow',
        decisionId: newEntityId(),
        policyVersion: 'isolated',
        expiresAt: null,
        obligations: []
      })
    }
  });
  await f.context.plugin(createHttpRequestProviderPlugin());
  const discovered = connectorToolCapabilities(host.registry, f.hostFacts);
  expect(discovered.find((tool) => tool.id === 'connector.http-request.get')).toMatchObject({
    title: '读取服务数据',
    description: expect.stringContaining('访问令牌')
  });
  expect(discovered.find((tool) => tool.id === 'connector.http-request.get')?.description).toBe(
    httpRequestConnectorDefinition().operations.find((operation) => operation.id === 'get')
      ?.description
  );
  const target = new ConnectorToolTarget({
    store: new InMemoryRunStore(),
    connections: () => host.service,
    connectionInvocation: () => host.invocation
  });
  cleanup.push(() => target.close());
  expect(target.describeCapability('connector.http-request.get')).toMatchObject({
    version: '2.0.0',
    sideEffect: 'none',
    description: expect.stringContaining('访问令牌')
  });
  const catalog = new SystemCapabilityCatalog(undefined, () => discovered);
  expect(catalog.list('connector.http-request.get')[0]?.description).toBe(
    target.describeCapability('connector.http-request.get')?.description
  );
  expect(target.describeCapability('connector.http-request.post')).toMatchObject({
    version: '2.0.0',
    sideEffect: 'external-unknown'
  });
});
