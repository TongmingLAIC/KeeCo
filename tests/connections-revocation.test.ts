import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createServer, type Server } from 'node:http';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { Context } from '@keeco/cordis';
import { newEntityId } from '@keeco/ids';
import { SqliteDatabase } from '@keeco/storage';
import { SecretsBox, generateMasterKey } from '@keeco/secrets';
import { SqlCredentialStore, credentialKey } from '@keeco/credentials';
import { AuthorizationPortService } from '@keeco/identity';
import type { Principal } from '@keeco/contracts';
import {
  ConnectorRegistry,
  EgressService,
  SqlConnectionCoreStore,
  openSqliteConnectionCoreStore,
  createConnectionsPlugin,
  type ConnectionsHost,
  type ProviderDefinition
} from '@keeco/connections';
import { openSqliteCredentialStore } from './helpers/local-stores.js';

// Real SQLite/AES-GCM credentials and HTTP protocol fixture; no external account/model claims.
let root: string;
let box: SecretsBox;
let server: Server;
let origin: string;
let status: number;
let received: Array<string | undefined>;
let db: SqliteDatabase;
let core: SqlConnectionCoreStore;
let credentials: SqlCredentialStore;
let ctx: Context;
let host: ConnectionsHost;
let beforeRevoke: () => Promise<void>;
let withdrawProvider: () => void;
const scope = { tenantId: newEntityId(), userId: newEntityId() };
const principal: Extract<Principal, { kind: 'account' }> = {
  kind: 'account',
  accountId: newEntityId(),
  scope,
  proof: { kind: 'session', sessionId: 'isolated' }
};

async function openHost() {
  db = await SqliteDatabase.open(join(root, 'connections.sqlite'));
  core = await openSqliteConnectionCoreStore(db);
  credentials = await openSqliteCredentialStore(db, box);
  ctx = new Context();
  const port = new AuthorizationPortService(ctx, { hostAuthority: 'account' });
  const registry = new ConnectorRegistry();
  const provider: ProviderDefinition = {
    id: 'protocol-fixture',
    title: 'Protocol fixture',
    appTypes: ['personal'],
    clientTypes: ['public'],
    authMethods: ['secret-input'],
    scopes: {},
    endpoints: { origins: [origin] },
    hooks: {
      revoke: async (fetch) => {
        await beforeRevoke();
        const response = await fetch(`${origin}/revoke`, { method: 'POST' });
        if (!response.ok) throw new Error('provider temporarily unavailable');
      }
    }
  };
  withdrawProvider = registry.provider(provider);
  await ctx.plugin(
    createConnectionsPlugin({
      store: credentials,
      resolveAccountId: async () => principal.accountId,
      coreStore: core,
      registry,
      egress: new EgressService(new Context()),
      authorization: port,
      evaluatorPort: port,
      hostFacts: {
        profile: 'web',
        platform: 'linux',
        arch: 'arm64',
        publicIngress: true,
        loopbackCallback: true,
        keystore: 'server-kms',
        clis: {}
      }
    })
  );
  host = ctx.connections;
}

async function closeHost() {
  await ctx.fiber.dispose();
  await db.close();
}
async function seed() {
  const id = newEntityId();
  await core.insertConnection({
    connectionId: id,
    ...scope,
    providerId: 'protocol-fixture',
    providerAppId: null,
    externalAccountId: null,
    authMethod: 'secret-input',
    grantedScopes: [],
    enabledOperations: [],
    status: 'active',
    credentialRevision: 1,
    expiresAt: null
  });
  await credentials.modifyRecord(scope.tenantId, credentialKey('connection', id), () => ({
    token: 'isolated-token'
  }));
  return id;
}
async function makeRetryDue(id: string) {
  await db.query('UPDATE connections SET revoke_retry_at=NULL WHERE id=?', [id]);
}

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), 'keeco-revocation-'));
  box = new SecretsBox({ masterKey: generateMasterKey() });
  status = 204;
  received = [];
  beforeRevoke = async () => {};
  server = createServer((request, response) => {
    received.push(request.headers.authorization);
    response.writeHead(status).end();
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('missing fixture address');
  origin = `http://127.0.0.1:${address.port}`;
  await openHost();
});
afterEach(async () => {
  await closeHost();
  server.closeAllConnections();
  await new Promise<void>((resolve) => server.close(() => resolve()));
  await rm(root, { recursive: true, force: true });
});

it('disables locally before remote revocation and retains the token until acknowledged', async () => {
  const id = await seed();
  beforeRevoke = async () => {
    expect((await core.connectionOf(id))?.status).toBe('revoke_pending');
    expect(await credentials.readRecord(scope.tenantId, credentialKey('connection', id))).toEqual({
      token: 'isolated-token'
    });
  };
  expect(await host.disconnectConnection(principal, id)).toMatchObject({ status: 'revoked' });
  expect(received).toEqual(['Bearer isolated-token']);
  expect(
    await credentials.readRecord(scope.tenantId, credentialKey('connection', id))
  ).toBeUndefined();
});

it('recovers failed remote revocation with encrypted credentials after a host/database restart', async () => {
  const id = await seed();
  status = 503;
  expect(await host.disconnectConnection(principal, id)).toMatchObject({
    status: 'revoke_pending'
  });
  expect(await credentials.readRecord(scope.tenantId, credentialKey('connection', id))).toEqual({
    token: 'isolated-token'
  });
  await makeRetryDue(id);
  await closeHost();
  status = 204;
  await openHost();
  await vi.waitFor(async () => expect((await core.connectionOf(id))?.status).toBe('revoked'), {
    timeout: 5_000
  });
  expect(received).toEqual(['Bearer isolated-token', 'Bearer isolated-token']);
  expect(
    await credentials.readRecord(scope.tenantId, credentialKey('connection', id))
  ).toBeUndefined();
});

it('does not replay provider revocation after a crash between acknowledgement and secret cleanup', async () => {
  const id = await seed();
  vi.spyOn(credentials, 'deleteRecordIf').mockRejectedValueOnce(new Error('storage busy'));
  expect(await host.disconnectConnection(principal, id)).toMatchObject({
    status: 'revoke_pending'
  });
  expect(received).toHaveLength(1);
  await makeRetryDue(id);
  await closeHost();
  await openHost();
  await vi.waitFor(async () => expect((await core.connectionOf(id))?.status).toBe('revoked'), {
    timeout: 5_000
  });
  expect(received).toHaveLength(1);
  expect(
    await credentials.readRecord(scope.tenantId, credentialKey('connection', id))
  ).toBeUndefined();
});

it('retains revocation intent and credentials while the provider plugin is absent', async () => {
  const id = await seed();
  withdrawProvider();
  expect(await host.disconnectConnection(principal, id)).toMatchObject({
    status: 'revoke_pending'
  });
  expect(received).toEqual([]);
  expect(await credentials.readRecord(scope.tenantId, credentialKey('connection', id))).toEqual({
    token: 'isolated-token'
  });
});

it('does not release credentials to a revocation hook after its provider is withdrawn', async () => {
  const id = await seed();
  beforeRevoke = async () => {
    withdrawProvider();
  };
  expect(await host.disconnectConnection(principal, id)).toMatchObject({
    status: 'revoke_pending'
  });
  expect(received).toEqual([]);
  expect(await credentials.readRecord(scope.tenantId, credentialKey('connection', id))).toEqual({
    token: 'isolated-token'
  });
});

it('continues authorization recovery scans while a provider revocation is stalled', async () => {
  const id = await seed();
  beforeRevoke = () => new Promise<void>(() => {});
  const scans = vi.spyOn(host.auth!, 'recoverPending');
  await core.beginRevocation(id);
  await vi.waitFor(() => expect(scans).toHaveBeenCalledTimes(2), { timeout: 3_500 });
  expect((await core.connectionOf(id))?.status).toBe('revoke_pending');
});

it('does not let a stale revocation worker erase a newer authorization credential', async () => {
  const id = await seed();
  const acknowledge = core.acknowledgeRevocation.bind(core);
  vi.spyOn(core, 'acknowledgeRevocation').mockImplementationOnce(async (...args) => {
    const acknowledged = await acknowledge(...args);
    // Another host takes over after A was suspended beyond its lease.
    await db.query('UPDATE connections SET revoke_lease_until=? WHERE id=?', [
      '2000-01-01T00:00:00.000Z',
      id
    ]);
    const now = new Date().toISOString();
    expect(
      await core.claimRevocation(
        id,
        'replacement-worker',
        now,
        new Date(Date.now() + 60_000).toISOString()
      )
    ).toMatchObject({ providerRevoked: true });
    await credentials.deleteRecord(scope.tenantId, credentialKey('connection', id));
    expect(await core.finishRevocation(id, 'replacement-worker', now)).toBe(true);
    // A later, intentional authorization owns this new credential.
    await credentials.modifyRecord(scope.tenantId, credentialKey('connection', id), () => ({
      token: 'new-token'
    }));
    await core.updateConnection(id, { status: 'active', credentialRevision: 2 });
    return acknowledged;
  });
  await host.disconnectConnection(principal, id);
  expect((await core.connectionOf(id))?.status).toBe('active');
  expect(await credentials.readRecord(scope.tenantId, credentialKey('connection', id))).toEqual({
    token: 'new-token'
  });
});

it('fences conditional deletion against a concurrent sealed-row replacement with the same payload', async () => {
  const id = await seed();
  const key = credentialKey('connection', id);
  expect(await credentials.deleteRecordIf(scope.tenantId, key, () => false)).toBe(false);
  expect(
    await credentials.deleteRecordIf(scope.tenantId, key, async () => {
      const sealed = box.encrypt(
        JSON.stringify({ token: 'isolated-token' }),
        Buffer.from(`credential-record\0${scope.tenantId}\0${key}`, 'utf8')
      );
      await db.query(
        'UPDATE credential_records SET sealed_payload=? WHERE tenant_id=? AND scope=? AND record_id=?',
        [sealed, scope.tenantId, 'connection', id]
      );
      return true;
    })
  ).toBe(false);
  expect(await credentials.readRecord(scope.tenantId, key)).toEqual({ token: 'isolated-token' });
  expect(await credentials.deleteRecordIf(scope.tenantId, key, () => true)).toBe(true);
  expect(await credentials.deleteRecordIf(scope.tenantId, key, () => true)).toBe(true);
  expect(await credentials.readRecord(scope.tenantId, key)).toBeUndefined();
});

it('coalesces concurrent disconnect requests through the durable lease', async () => {
  const id = await seed();
  let release!: () => void;
  let entered!: () => void;
  const started = new Promise<void>((resolve) => {
    entered = resolve;
  });
  const hold = new Promise<void>((resolve) => {
    release = resolve;
  });
  beforeRevoke = async () => {
    entered();
    await hold;
  };
  const first = host.disconnectConnection(principal, id);
  await started;
  const fallback = setTimeout(release, 200);
  const second = await host.disconnectConnection(principal, id);
  release();
  clearTimeout(fallback);
  expect(await first).toMatchObject({ status: 'revoked' });
  expect(second).toMatchObject({ status: 'revoke_pending' });
  expect(received).toEqual(['Bearer isolated-token']);
});

it('blocks later requests of an already running connector while retained credentials await revocation', async () => {
  const id = await seed();
  let entered!: () => void;
  let release!: () => void;
  const started = new Promise<void>((resolve) => {
    entered = resolve;
  });
  const hold = new Promise<void>((resolve) => {
    release = resolve;
  });
  host.connector({
    id: 'protocol-read',
    provider: 'protocol-fixture',
    version: '1',
    operations: [
      {
        id: 'read',
        title: 'Read',
        version: '1',
        effect: 'none',
        requiredScopes: [],
        dataClasses: [],
        resourceType: 'protocol.read',
        inputSchema: {},
        timeoutMs: 5_000
      }
    ],
    invoke: async (_op, _input, exec) => {
      await exec.fetch(`${origin}/first`);
      entered();
      await hold;
      await exec.fetch(`${origin}/second`);
      return 'should not succeed';
    }
  });
  const invocation = host.invocation!.invoke({
    scope,
    principal,
    connectorId: 'protocol-read',
    operationId: 'read',
    connectionId: id,
    input: {},
    call: { runId: newEntityId(), callId: newEntityId() }
  });
  await started;
  status = 503;
  const disconnected = await host.disconnectConnection(principal, id);
  release();
  expect(disconnected?.status).toBe('revoke_pending');
  await expect(invocation).rejects.toMatchObject({ code: 'connection_reauth' });
  expect(received).toHaveLength(2); // first read + failed revoke, never second read
});

it('rejects a credential read that finishes after disconnection has returned', async () => {
  const id = await seed();
  let release!: () => void;
  let entered!: () => void;
  const started = new Promise<void>((resolve) => {
    entered = resolve;
  });
  const hold = new Promise<void>((resolve) => {
    release = resolve;
  });
  const read = credentials.readRecord.bind(credentials);
  vi.spyOn(credentials, 'readRecord').mockImplementationOnce(async (...args) => {
    const payload = await read(...args);
    entered();
    await hold;
    return payload;
  });
  host.connector({
    id: 'protocol-read',
    provider: 'protocol-fixture',
    version: '1',
    operations: [
      {
        id: 'read',
        title: 'Read',
        version: '1',
        effect: 'none',
        requiredScopes: [],
        dataClasses: [],
        resourceType: 'protocol.read',
        inputSchema: {},
        timeoutMs: 5_000
      }
    ],
    invoke: async (_op, _input, exec) => {
      await exec.fetch(`${origin}/business`);
      return 'done';
    }
  });
  const invocation = host.invocation!.invoke({
    scope,
    principal,
    connectorId: 'protocol-read',
    operationId: 'read',
    connectionId: id,
    input: {},
    call: { runId: newEntityId(), callId: newEntityId() }
  });
  await started;
  status = 503;
  const disconnected = await host.disconnectConnection(principal, id);
  release();
  expect(disconnected?.status).toBe('revoke_pending');
  await expect(invocation).rejects.toMatchObject({ code: 'connection_reauth' });
  expect(received).toHaveLength(1); // failed revoke only
});
