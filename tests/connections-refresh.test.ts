import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createServer, type Server } from 'node:http';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { Context } from '@keeco/cordis';
import { AuthorizationPortService } from '@keeco/identity';
import type { Principal } from '@keeco/contracts';
import { newEntityId } from '@keeco/ids';
import { SqliteDatabase } from '@keeco/storage';
import { SecretsBox, generateMasterKey } from '@keeco/secrets';
import { SqlCredentialStore, credentialKey } from '@keeco/credentials';
import {
  ConnectorRegistry,
  EgressService,
  SqlConnectionCoreStore,
  openSqliteConnectionCoreStore,
  ConnectionRefreshService,
  createConnectionsPlugin
} from '@keeco/connections';
import { mailOAuthHooks } from '../packages/plugins/src/modules/mail/oauth.js';
import { openSqliteCredentialStore } from './helpers/local-stores.js';

// Isolated real SQLite/encryption/HTTP protocol fixture; no external account or model acceptance.
let root: string;
let db: SqliteDatabase;
let store: SqlConnectionCoreStore;
let credentials: SqlCredentialStore;
let server: Server;
let origin: string;
let calls: number;
let status: number;
let beforeReply: () => Promise<void>;
let services: ConnectionRefreshService[];
let registry: ConnectorRegistry;
let egress: EgressService;
let connectionId: string;
let userId: string;
let resourceTokens: Array<string | undefined>;
const tenantId = newEntityId();

function barrier() {
  let resolve!: () => void;
  const promise = new Promise<void>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), 'keeco-refresh-'));
  db = await SqliteDatabase.open(join(root, 'store.sqlite'));
  store = await openSqliteConnectionCoreStore(db);
  credentials = await openSqliteCredentialStore(
    db,
    new SecretsBox({ masterKey: generateMasterKey() })
  );
  calls = 0;
  resourceTokens = [];
  status = 200;
  beforeReply = async () => {};
  server = createServer(async (req, res) => {
    if (req.url === '/resource') {
      resourceTokens.push(req.headers.authorization);
      res.writeHead(req.headers.authorization === 'Bearer new' ? 200 : 401);
      res.end('resource');
      return;
    }
    calls++;
    await beforeReply();
    res.writeHead(status, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ accessToken: 'new', refreshToken: 'rotated' }));
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('server address');
  origin = `http://127.0.0.1:${address.port}`;
  registry = new ConnectorRegistry();
  registry.provider({
    id: 'fixture',
    title: 'Fixture',
    appTypes: ['personal'],
    clientTypes: ['public'],
    authMethods: ['device-code'],
    scopes: {},
    endpoints: { origins: [origin] },
    hooks: {
      refresh: async ({ fetch }) => {
        const response = await fetch(`${origin}/token`, { method: 'POST' });
        if (response.status === 400) return { kind: 'expired' };
        if (!response.ok) throw new Error('transient failure must not expose secrets');
        return {
          kind: 'refreshed',
          credential: await response.json(),
          grantedScopes: ['read'],
          expiresAt: null
        };
      }
    }
  });
  egress = new EgressService(new Context());
  services = [
    new ConnectionRefreshService({ store, credentials, registry, egress }),
    new ConnectionRefreshService({ store, credentials, registry, egress })
  ];
  connectionId = newEntityId();
  userId = newEntityId();
  await store.insertConnection({
    connectionId,
    tenantId,
    userId,
    providerId: 'fixture',
    providerAppId: null,
    externalAccountId: null,
    authMethod: 'device-code',
    grantedScopes: ['read'],
    enabledOperations: [],
    status: 'active',
    credentialRevision: 1,
    expiresAt: null
  });
  await credentials.modifyRecord(tenantId, credentialKey('connection', connectionId), () => ({
    accessToken: 'old',
    refreshToken: 'first'
  }));
});

afterEach(async () => {
  await Promise.all(services.map((service) => service.close()));
  server.closeAllConnections();
  await new Promise<void>((resolve) => server.close(() => resolve()));
  await db.close();
  await rm(root, { recursive: true, force: true });
});
const request = () => ({ tenantId, connectionId, expectedRevision: 1 });

it.each([
  ['original', 200, 'active', 2],
  ['different', 200, 'reauth_required', 1],
  ['unknown', 503, 'active', 1]
] as const)(
  'only publishes a refreshed token for the bound mailbox (%s)',
  async (sub, code, state, revision) => {
    const providerId = 'google-mail';
    const token = 'https://oauth2.googleapis.com/token';
    const identity = 'https://openidconnect.googleapis.com/v1/userinfo';
    const email = 'user@example.org';
    const sent: [string, string | null][] = [];
    registry.provider({
      id: providerId,
      title: 'Mail',
      appTypes: ['personal'],
      clientTypes: ['public'],
      authMethods: ['oauth-pkce'],
      scopes: {},
      endpoints: { origins: [token, identity].map((url) => new URL(url).origin) },
      hooks: mailOAuthHooks(providerId),
      redirectPolicy: 'manual',
      transport: {
        prepare: async () => ({
          send: async (request) => {
            sent.push([request.url, request.headers.get('authorization')]);
            return request.url === token
              ? Response.json({ access_token: 'new', refresh_token: 'rotated', expires_in: 3600 })
              : Response.json({ sub, email, email_verified: true }, { status: code });
          }
        })
      }
    });
    const { appId: providerAppId } = await store.saveApp({
      providerId,
      appType: 'personal',
      clientType: 'public',
      clientId: 'client',
      redirectUris: [],
      tenantId,
      owner: { kind: 'account', id: newEntityId() }
    });
    const { id: externalAccountId } = await store.upsertExternalAccount({
      providerId,
      providerAppId,
      subject: 'original',
      label: email,
      tenantKey: null
    });
    await db.query(
      "UPDATE connections SET provider_id=?, provider_app_id=?, external_account_id=?, auth_method='oauth-pkce' WHERE id=?",
      [providerId, providerAppId, externalAccountId, connectionId]
    );
    await services[0]!.refresh(request());
    expect(sent).toEqual([
      [token, null],
      [identity, 'Bearer new']
    ]);
    expect(await store.connectionOf(connectionId)).toMatchObject({
      status: state,
      credentialRevision: revision
    });
    expect(
      await credentials.readRecord(tenantId, credentialKey('connection', connectionId))
    ).toEqual(
      revision === 2
        ? { accessToken: 'new', refreshToken: 'rotated' }
        : { accessToken: 'old', refreshToken: 'first' }
    );
  }
);

it('coalesces same-host and cross-host refresh and reuses a newer revision for a late 401', async () => {
  const results = await Promise.all([
    services[0]!.refresh(request()),
    services[0]!.refresh(request()),
    services[1]!.refresh(request())
  ]);
  expect(results).toEqual(Array(3).fill({ accessToken: 'new', refreshToken: 'rotated' }));
  expect(calls).toBe(1);
  expect((await store.connectionOf(connectionId))?.credentialRevision).toBe(2);
  expect(await services[1]!.refresh(request())).toMatchObject({ accessToken: 'new' });
  expect(calls).toBe(1);
});

it('does not publish a rotated token after disconnect', async () => {
  beforeReply = async () => {
    await store.beginRevocation(connectionId);
  };
  expect(await services[0]!.refresh(request())).toBeNull();
  expect((await store.connectionOf(connectionId))?.status).toBe('revoke_pending');
  expect(
    await credentials.readRecord(tenantId, credentialKey('connection', connectionId))
  ).toMatchObject({ accessToken: 'old' });
});

it('retains the original token and durably prevents retry storms on transient failure', async () => {
  status = 503;
  expect(await services[0]!.refresh(request())).toBeNull();
  expect(await services[1]!.refresh(request())).toBeNull();
  expect(calls).toBe(1);
  expect((await store.connectionOf(connectionId))?.status).toBe('active');
  expect(
    await credentials.readRecord(tenantId, credentialKey('connection', connectionId))
  ).toMatchObject({ accessToken: 'old' });
});

it('marks a rejected refresh grant as needing authorization without deleting revocation material', async () => {
  status = 400;
  expect(await services[0]!.refresh(request())).toBeNull();
  expect((await store.connectionOf(connectionId))?.status).toBe('reauth_required');
  expect(
    await credentials.readRecord(tenantId, credentialKey('connection', connectionId))
  ).toMatchObject({ refreshToken: 'first' });
});

it.each([false, true])(
  'host invokes through refresh and authorized egress (expired=%s)',
  async (expired) => {
    if (expired)
      await store.updateConnection(connectionId, { expiresAt: '2000-01-01T00:00:00.000Z' });
    registry.connector({
      id: 'fixture-read',
      provider: 'fixture',
      version: '1.0.0',
      operations: [
        {
          id: 'read',
          title: 'Read',
          version: '1.0.0',
          effect: 'none',
          requiredScopes: ['read'],
          dataClasses: [],
          resourceType: 'connections.connection',
          inputSchema: {},
          timeoutMs: 5_000
        }
      ],
      invoke: async (_operation, _input, exec) => (await exec.fetch(`${origin}/resource`)).status
    });
    const ctx = new Context();
    const port = new AuthorizationPortService(ctx, { hostAuthority: 'account' });
    const principal: Principal = {
      kind: 'account',
      accountId: newEntityId(),
      scope: { tenantId, userId },
      proof: { kind: 'session', sessionId: 'isolated-refresh' }
    };
    await ctx.plugin(
      createConnectionsPlugin({
        store: credentials,
        coreStore: store,
        registry,
        egress,
        resolveAccountId: async () => principal.accountId,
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
    try {
      const result = await ctx.connections.invocation!.invoke({
        principal,
        scope: { tenantId, userId },
        connectorId: 'fixture-read',
        connectionId,
        operationId: 'read',
        input: {},
        call: { runId: 'isolated', callId: 'read' }
      });
      expect(result.output).toBe(200);
      expect(calls).toBe(1);
      expect(resourceTokens).toEqual(expired ? ['Bearer new'] : ['Bearer old', 'Bearer new']);
    } finally {
      await ctx.fiber.dispose();
    }
  }
);

it('never refreshes through a product application absent from the current host', async () => {
  const app = await store.saveApp({
    providerId: 'fixture',
    appType: 'product',
    clientType: 'public',
    clientId: 'retired-product',
    redirectUris: [],
    tenantId: null
  });
  await db.query('UPDATE connections SET provider_app_id=? WHERE id=?', [app.appId, connectionId]);
  expect(await services[0]!.refresh(request())).toBeNull();
  expect(calls).toBe(0);
});

it('reads a personal app secret from its persisted partition after an account scope change', async () => {
  const appTenant = newEntityId();
  const app = await store.saveApp({
    providerId: 'fixture',
    appType: 'personal',
    clientType: 'confidential',
    clientId: 'client',
    redirectUris: [],
    tenantId: appTenant,
    owner: { kind: 'account', id: newEntityId() }
  });
  await credentials.modifyRecord(appTenant, credentialKey('provider-app', app.appId), () => ({
    clientSecret: 'app-secret'
  }));
  await db.query('UPDATE connections SET provider_app_id=? WHERE id=?', [app.appId, connectionId]);
  const original = registry.providerOf('fixture')!;
  const refresh = original.hooks.refresh!;
  // Registration is trusted; wrap the protocol hook to check the secret selected by the host.
  original.hooks.refresh = async (input) => {
    expect(input.app?.clientSecret).toBe('app-secret');
    return refresh(input);
  };
  expect(await services[0]!.refresh(request())).toMatchObject({ accessToken: 'new' });
});

it('rejects publication if the provider app is retired while the refresh request is in flight', async () => {
  const app = await store.saveApp({
    providerId: 'fixture',
    appType: 'personal',
    clientType: 'public',
    clientId: 'client',
    redirectUris: [],
    tenantId,
    owner: { kind: 'account', id: newEntityId() }
  });
  await db.query('UPDATE connections SET provider_app_id=? WHERE id=?', [app.appId, connectionId]);
  beforeReply = async () => {
    await db.query("UPDATE connection_provider_apps SET status='retired' WHERE id=?", [app.appId]);
  };
  expect(await services[0]!.refresh(request())).toBeNull();
  expect((await store.connectionOf(connectionId))?.credentialRevision).toBe(1);
  expect(
    await credentials.readRecord(tenantId, credentialKey('connection', connectionId))
  ).toMatchObject({ accessToken: 'old' });
});

it('refuses late publication after the persistent lease expires', async () => {
  beforeReply = async () => {
    await db.query(
      "UPDATE connections SET refresh_lease_until='2000-01-01T00:00:00.000Z' WHERE id=?",
      [connectionId]
    );
  };
  expect(await services[0]!.refresh(request())).toBeNull();
  expect((await store.connectionOf(connectionId))?.credentialRevision).toBe(1);
  expect(
    await credentials.readRecord(tenantId, credentialKey('connection', connectionId))
  ).toMatchObject({ accessToken: 'old' });
});

it('cancels a caller without cancelling another caller sharing the token exchange', async () => {
  const entered = barrier();
  const release = barrier();
  beforeReply = async () => {
    entered.resolve();
    await release.promise;
  };
  const abort = new AbortController();
  const first = services[0]!.refresh({ ...request(), signal: abort.signal });
  const rejected = expect(first).rejects.toBeDefined();
  const second = services[0]!.refresh(request());
  await entered.promise;
  abort.abort();
  await rejected;
  release.resolve();
  expect(await second).toMatchObject({ accessToken: 'new' });
  expect(calls).toBe(1);
});

it('host shutdown aborts an in-flight exchange and drains before the database closes', async () => {
  const entered = barrier();
  const release = barrier();
  beforeReply = async () => {
    entered.resolve();
    await release.promise;
  };
  const work = services[0]!.refresh(request());
  await entered.promise;
  await services[0]!.close();
  expect(await work).toBeNull();
  release.resolve();
  expect((await store.connectionOf(connectionId))?.credentialRevision).toBe(1);
  expect(
    await credentials.readRecord(tenantId, credentialKey('connection', connectionId))
  ).toMatchObject({ accessToken: 'old' });
});

it('does not start a token exchange for an already cancelled caller', async () => {
  const read = vi.spyOn(store, 'connectionOf');
  const abort = new AbortController();
  abort.abort();
  await expect(services[0]!.refresh({ ...request(), signal: abort.signal })).rejects.toBeDefined();
  expect(read).not.toHaveBeenCalled();
  await services[0]!.close();
  expect(calls).toBe(0);
  expect(await store.refreshInProgress(connectionId, tenantId, 1)).toBe(false);
});

it('passes the shared refresh lifetime and original authentication binding to the provider', async () => {
  const original = registry.providerOf('fixture')!.hooks.refresh!;
  let observed: unknown;
  registry.providerOf('fixture')!.hooks.refresh = async (input) => {
    observed = input;
    expect(input.signal).toBeInstanceOf(AbortSignal);
    expect(input.signal.aborted).toBe(false);
    expect(input.authMethod).toBe('device-code');
    expect(input.connectionId).toBe(connectionId);
    expect(input.providerAppId).toBeNull();
    return original(input);
  };
  expect(await services[0]!.refresh(request())).toMatchObject({ accessToken: 'new' });
  expect(observed).toBeDefined();
});
