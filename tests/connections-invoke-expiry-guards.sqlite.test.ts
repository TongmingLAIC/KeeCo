import { createServer } from 'node:http';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { Context } from '@keeco/cordis';
import { SqlCredentialStore, credentialKey } from '@keeco/credentials';
import { newEntityId } from '@keeco/ids';
import { applyCredentialsSchema } from '@keeco/local-schema';
import { SecretsBox, generateMasterKey } from '@keeco/secrets';
import { SqliteDatabase, sqliteEngine } from '@keeco/storage';
import {
  ConnectionInvocationService,
  ConnectionInvokeError,
  ConnectorRegistry,
  EgressService,
  effectiveConnectionStatus,
  openSqliteConnectionCoreStore
} from '@keeco/connections';
import type { Decision, HostFacts, Principal } from '@keeco/contracts';

const cleanups: Array<() => Promise<unknown>> = [];

afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

async function createInvokeHarness(options: {
  authorize: () => Promise<Decision>;
  withRefresh?: boolean;
  now?: () => Date;
}) {
  let upstreamCalls = 0;
  const server = createServer((_req, res) => {
    upstreamCalls += 1;
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ ok: true, calls: upstreamCalls }));
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  cleanups.push(async () => {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  });
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('expected TCP port');
  const origin = `http://127.0.0.1:${address.port}`;

  const dir = await mkdtemp(join(tmpdir(), 'keeco-conn-invoke-expiry-'));
  const db = await SqliteDatabase.open(join(dir, 'connections.sqlite'));
  cleanups.push(async () => {
    await db.close();
    await rm(dir, { recursive: true, force: true });
  });

  const store = await openSqliteConnectionCoreStore(db);
  await applyCredentialsSchema(db);
  const credentials = new SqlCredentialStore(
    sqliteEngine(db),
    new SecretsBox({ masterKey: generateMasterKey() })
  );
  const context = new Context();
  cleanups.push(() => context.fiber.dispose());
  const egress = new EgressService(context);
  const registry = new ConnectorRegistry();

  registry.provider({
    id: 'demo-api',
    title: 'Demo API',
    appTypes: ['personal'],
    clientTypes: ['public'],
    authMethods: ['oauth-pkce'],
    scopes: { read: { title: 'Read', dataClasses: [] } },
    hooks: {
      ...(options.withRefresh
        ? {
            refresh: async () => ({
              kind: 'refreshed',
              credential: { accessToken: 'refreshed-token' },
              grantedScopes: ['read'],
              expiresAt: new Date(Date.now() + 3_600_000).toISOString()
            })
          }
        : {})
    },
    endpoints: { origins: [origin] }
  });

  let connectorExecCalls = 0;
  registry.connector({
    id: 'demo-connector',
    provider: 'demo-api',
    version: '1.0.0',
    operations: [
      {
        id: 'ping',
        title: 'Ping',
        version: '1.0.0',
        effect: 'idempotent',
        requiredScopes: ['read'],
        dataClasses: [],
        resourceType: 'demo.resource',
        inputSchema: {},
        timeoutMs: 5_000
      }
    ],
    invoke: async (_operation, _input, exec) => {
      connectorExecCalls += 1;
      const res = await exec.fetch(`${origin}/ping`);
      return res.json();
    }
  });

  const hostFacts: HostFacts = {
    profile: 'desktop',
    platform: 'linux',
    arch: 'x64',
    publicIngress: false,
    loopbackCallback: true,
    keystore: 'keychain',
    clis: {}
  };
  const scope = { tenantId: newEntityId(), userId: newEntityId() };
  const principal: Principal = {
    kind: 'account',
    accountId: newEntityId(),
    scope,
    proof: { kind: 'session', sessionId: newEntityId() }
  };

  const connectionId = newEntityId();
  await credentials.modifyRecord(scope.tenantId, credentialKey('connection', connectionId), () => ({
    accessToken: 'real-secret-token'
  }));
  await store.insertConnection({
    connectionId,
    tenantId: scope.tenantId,
    userId: scope.userId,
    providerId: 'demo-api',
    providerAppId: null,
    externalAccountId: 'acct-1',
    displayLabel: 'Demo Account',
    authMethod: 'oauth-pkce',
    grantedScopes: ['read'],
    enabledOperations: [],
    status: 'active',
    credentialRevision: 1,
    expiresAt: new Date(Date.now() + 3_600_000).toISOString()
  });

  const service = new ConnectionInvocationService({
    store,
    credentials,
    registry,
    egress,
    authorization: { authorize: options.authorize },
    hostFacts,
    ...(options.now ? { now: options.now } : {}),
    ...(options.withRefresh
      ? {
          refresh: {
            refresh: async () => null
          }
        }
      : {})
  });

  return {
    db,
    store,
    service,
    scope,
    principal,
    connectionId,
    call: { runId: newEntityId(), callId: newEntityId() },
    getConnectorExecCalls: () => connectorExecCalls,
    getUpstreamCalls: () => upstreamCalls
  };
}

describe('ConnectionInvocationService expiry fail-closed guards (SQLite)', () => {
  it('rejects invoke when initial authorization decision expiresAt is unparseable or empty', async () => {
    for (const badExpiry of ['not-a-timestamp', '']) {
      const harness = await createInvokeHarness({
        authorize: async () => ({
          effect: 'allow',
          decisionId: newEntityId(),
          policyVersion: 'v1',
          expiresAt: badExpiry,
          obligations: []
        })
      });

      await expect(
        harness.service.invoke({
          principal: harness.principal,
          scope: harness.scope,
          connectorId: 'demo-connector',
          operationId: 'ping',
          connectionId: harness.connectionId,
          input: {},
          call: harness.call
        })
      ).rejects.toMatchObject({
        name: 'ConnectionInvokeError',
        code: 'authorization_refused'
      });
      expect(harness.getConnectorExecCalls()).toBe(0);
      expect(harness.getUpstreamCalls()).toBe(0);
    }
  });

  it('rejects invoke when re-validated authorization decision expiresAt is unparseable', async () => {
    let calls = 0;
    const harness = await createInvokeHarness({
      authorize: async () => {
        calls += 1;
        return {
          effect: 'allow',
          decisionId: newEntityId(),
          policyVersion: 'v1',
          expiresAt:
            calls === 1 ? new Date(Date.now() + 3_600_000).toISOString() : 'not-a-timestamp',
          obligations: []
        };
      }
    });

    await expect(
      harness.service.invoke({
        principal: harness.principal,
        scope: harness.scope,
        connectorId: 'demo-connector',
        operationId: 'ping',
        connectionId: harness.connectionId,
        input: {},
        call: harness.call
      })
    ).rejects.toMatchObject({
      name: 'ConnectionInvokeError',
      code: 'authorization_refused'
    });
    expect(harness.getConnectorExecCalls()).toBe(0);
    expect(harness.getUpstreamCalls()).toBe(0);
  });

  it('rejects invoke with connection_expired when persisted SQLite expires_at is corrupted or empty on a refreshable or bound connection', async () => {
    for (const badExpiry of ['corrupted-timestamp', '']) {
      const harness = await createInvokeHarness({
        authorize: async () => ({
          effect: 'allow',
          decisionId: newEntityId(),
          policyVersion: 'v1',
          expiresAt: new Date(Date.now() + 3_600_000).toISOString(),
          obligations: []
        }),
        withRefresh: true
      });

      await harness.db.query('UPDATE connections SET expires_at = ? WHERE id = ?', [
        badExpiry,
        harness.connectionId
      ]);

      await expect(
        harness.service.invoke({
          principal: harness.principal,
          scope: harness.scope,
          connectorId: 'demo-connector',
          operationId: 'ping',
          connectionId: harness.connectionId,
          input: {},
          call: harness.call,
          resolveBinding: async () => ({
            kind: 'local',
            connectionId: harness.connectionId
          })
        })
      ).rejects.toSatisfy(
        (error: unknown) =>
          error instanceof ConnectionInvokeError && error.code === 'connection_expired'
      );
      expect(harness.getConnectorExecCalls()).toBe(0);
      expect(harness.getUpstreamCalls()).toBe(0);
    }
  });

  it('rejects invoke with connection_expired when persisted expires_at becomes corrupted before credential read', async () => {
    let corrupted = false;
    let dbRef: SqliteDatabase | null = null;
    let connIdRef = '';
    const harness = await createInvokeHarness({
      authorize: async () => {
        if (!corrupted && dbRef) {
          corrupted = true;
          await dbRef.query('UPDATE connections SET expires_at = ? WHERE id = ?', [
            'corrupted-timestamp',
            connIdRef
          ]);
        }
        return {
          effect: 'allow',
          decisionId: newEntityId(),
          policyVersion: 'v1',
          expiresAt: new Date(Date.now() + 3_600_000).toISOString(),
          obligations: []
        };
      }
    });
    dbRef = harness.db;
    connIdRef = harness.connectionId;

    await expect(
      harness.service.invoke({
        principal: harness.principal,
        scope: harness.scope,
        connectorId: 'demo-connector',
        operationId: 'ping',
        connectionId: harness.connectionId,
        input: {},
        call: harness.call
      })
    ).rejects.toSatisfy(
      (error: unknown) =>
        error instanceof ConnectionInvokeError && error.code === 'connection_expired'
    );
    expect(harness.getConnectorExecCalls()).toBe(0);
    expect(harness.getUpstreamCalls()).toBe(0);
  });

  it('requires reauth in prepare and excludes corrupted/empty expires_at in resolve even if refreshable', async () => {
    for (const badExpiry of ['corrupted-timestamp', '']) {
      const harness = await createInvokeHarness({
        authorize: async () => ({
          effect: 'allow',
          decisionId: newEntityId(),
          policyVersion: 'v1',
          expiresAt: null,
          obligations: []
        }),
        withRefresh: true
      });

      await harness.db.query('UPDATE connections SET expires_at = ? WHERE id = ?', [
        badExpiry,
        harness.connectionId
      ]);

      const prepared = await harness.service.prepare({
        principal: harness.principal,
        connectorId: 'demo-connector',
        operationId: 'ping',
        connectionId: harness.connectionId
      });
      expect(prepared.kind).toBe('required');
      if (prepared.kind === 'required') {
        expect(prepared.requirement.reason).toBe('reauth');
      }

      const resolved = await harness.service.resolve({
        scope: harness.scope,
        connectorId: 'demo-connector'
      });
      expect(resolved.kind).toBe('required');
    }
  });

  it('excludes expiring connections from resolve when the clock is invalid, even if refreshable', async () => {
    const harness = await createInvokeHarness({
      authorize: async () => ({
        effect: 'allow',
        decisionId: newEntityId(),
        policyVersion: 'v1',
        expiresAt: null,
        obligations: []
      }),
      withRefresh: true,
      now: () => new Date(Number.NaN)
    });

    const resolved = await harness.service.resolve({
      scope: harness.scope,
      connectorId: 'demo-connector'
    });
    expect(resolved.kind).toBe('required');
  });

  it('succeeds on valid future and null expiries (positive control)', async () => {
    const harness = await createInvokeHarness({
      authorize: async () => ({
        effect: 'allow',
        decisionId: newEntityId(),
        policyVersion: 'v1',
        expiresAt: new Date(Date.now() + 3_600_000).toISOString(),
        obligations: []
      })
    });

    const result = await harness.service.invoke({
      principal: harness.principal,
      scope: harness.scope,
      connectorId: 'demo-connector',
      operationId: 'ping',
      connectionId: harness.connectionId,
      input: {},
      call: harness.call
    });
    expect(result.outcome).toBe('succeeded');
    expect(result.output).toEqual({ ok: true, calls: 1 });
    expect(harness.getConnectorExecCalls()).toBe(1);
    expect(harness.getUpstreamCalls()).toBe(1);
  });
});

describe('effectiveConnectionStatus expiry fail-closed guard', () => {
  const baseRecord = {
    connectionId: 'conn-1',
    connectorId: 'demo-connector',
    ownerKind: 'account' as const,
    ownerId: 'acct-1',
    visibility: 'personal' as const,
    accountLabel: 'Demo',
    grantedOperations: ['ping'],
    credential: { accessToken: 'test-token' },
    credentialRevision: 1,
    status: 'active' as const,
    connectedAt: '2026-10-01T00:00:00.000Z',
    expiresAt: null as string | null
  };

  it('treats corrupted and empty expiresAt strings as expired while preserving null and future timestamps', () => {
    expect(effectiveConnectionStatus({ ...baseRecord, expiresAt: 'not-a-timestamp' })).toBe(
      'expired'
    );
    expect(effectiveConnectionStatus({ ...baseRecord, expiresAt: '' })).toBe('expired');
    expect(
      effectiveConnectionStatus({ ...baseRecord, expiresAt: '2020-01-01T00:00:00.000Z' })
    ).toBe('expired');
    expect(effectiveConnectionStatus({ ...baseRecord, expiresAt: null })).toBe('active');
    expect(
      effectiveConnectionStatus({
        ...baseRecord,
        expiresAt: new Date(Date.now() + 3_600_000).toISOString()
      })
    ).toBe('active');
    expect(
      effectiveConnectionStatus({
        ...baseRecord,
        status: 'revoked',
        expiresAt: 'not-a-timestamp'
      })
    ).toBe('revoked');
  });
});
