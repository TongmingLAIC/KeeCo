import { Context, type Fiber } from '@keeco/cordis';
import {
  ConnectionsService,
  createConnectionsPlugin,
  createConnectorPlugin,
  createInMemoryTestConnector
} from '@keeco/connections';
import { createCredentialsPlugin } from '@keeco/credentials';
import { SecretsBox, generateMasterKey } from '@keeco/secrets';
import { createDeviceConnectorPlugin } from '../packages/plugins/src/modules/connections/devices/index.js';
import { registerConnectorRoutes } from '../apps/api/src/connectors.js';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { resolvePersonalDataRoot, SqliteDatabase } from '@keeco/storage/local';
import {
  openSqliteAccountIdentityStore,
  openSqliteAccountMergeStore,
  openSqliteDeviceTrustStore
} from '@keeco/identity';
import Fastify, { type FastifyRequest } from 'fastify';
import { registerConnectionTransportRoutes } from '../apps/api/src/connection-transport.js';
import { readSessionToken } from '../apps/api/src/session-auth.js';
import type { FastifyInstance } from 'fastify';
import { openSqliteCredentialStore } from './helpers/local-stores.js';

/**
 * B-batch connection transport routes (interfaces.md §9.3) — WRITTEN, NOT
 * RUN — executed in the unified verification phase.
 *
 * Fastify inject over REAL identity stores on one fresh SQLite database,
 * wired exactly like the personal-local entry: the bootstrap device is minted
 * through SqlAccountIdentityStore.localDefault (a real acs_ token AND a
 * real identity_login_devices row, so the device-trust port's own session
 * joins resolve), and the account-merge store resolves proofs through the
 * same account store. No fake token facade — the ports decide everything.
 *
 * Honest scope note: the local-default account is a per-database singleton,
 * so a full two-account merge lifecycle cannot be minted here. The merge
 * surface is covered at the transport level through the same-account refusal
 * (deterministic from one real token) and the null resolution envelope; the
 * dual-proof lifecycle itself is covered by the identity-domain suites.
 */

const HOST = '127.0.0.1';
const COOKIE = 'keeco_session';
/** Bootstrap device key: the local device starts at credential generation 1. */
const LOCAL_DEVICE_KEY = 'kdk-local-0123456789abcdef';
const NEW_DEVICE_KEY = 'kdk-new-fedcba9876543210';
const NEXT_LOCAL_KEY = 'kdk-next-abcdef0123456789';
/** Issued by the credential-proof rotation leg below (generation 3). */
const NEXT_GENERATION_KEY = 'kdk-credential-proof-0123456789';

describe('connection transport routes (real identity stores)', () => {
  let directory: string;
  let database: SqliteDatabase;
  let app: FastifyInstance;
  let token: string;
  let accountId: string;
  let connections: ConnectionsService;
  let context: Context;
  const fibers: Fiber[] = [];
  let tenantId: string;
  let userId: string;
  const actors = new WeakMap<FastifyRequest, { tenantId: string; userId: string }>();
  let cookieAuth: Record<string, string>;

  const issue = async (
    extraHeaders: Record<string, string> = {},
    payload: object = { purpose: 'device-connect' }
  ) =>
    app.inject({
      method: 'POST',
      url: '/api/v1/connectors/devices/pairing/invitations',
      headers: { host: HOST, ...extraHeaders },
      payload
    });

  beforeAll(async () => {
    directory = await mkdtemp(join(tmpdir(), 'keeco-connection-transport-'));
    database = await SqliteDatabase.open(resolvePersonalDataRoot(directory).databaseFile);

    const accounts = await openSqliteAccountIdentityStore(database, {
      sessionTtlMs: 60 * 60_000,
      rememberMeTtlMs: 30 * 24 * 60 * 60_000
    });
    const deviceTrust = await openSqliteDeviceTrustStore(database);
    const accountMerge = await openSqliteAccountMergeStore(database, async (presented) => {
      const principal = await accounts.resolve(presented);
      return principal ? { accountId: principal.authentication.accountId } : null;
    });

    // Real bootstrap: acs_ token + login-device row (+ generation-1 device
    // credential because the bootstrap metadata carries a device key).
    const bootstrap = await accounts.localDefault({
      ip: '127.0.0.1',
      userAgent: 'connection-transport-test',
      deviceKey: LOCAL_DEVICE_KEY
    });
    tenantId = bootstrap.tenantId;
    token = bootstrap.login.token;
    accountId = bootstrap.login.principal.authentication.accountId;
    cookieAuth = { host: HOST, cookie: `${COOKIE}=${token}` };

    const owner = await accounts.ownerUser(accountId);
    if (!owner) throw new Error('Expected account owner');
    userId = owner.userId;
    // Account protocol fixture: real account proofs, independent of the client host.
    app = Fastify({ logger: false });
    app.addHook('onRequest', async (request) => {
      const proof = readToken(request);
      const principal = proof ? await accounts.resolve(proof) : null;
      const scope = principal ? await accounts.ownerUser(principal.authentication.accountId) : null;
      if (scope) actors.set(request, scope);
    });
    const readToken = (request: import('fastify').FastifyRequest) => {
      const header = request.headers.authorization;
      return typeof header === 'string' && header.startsWith('Bearer ')
        ? header.slice('Bearer '.length)
        : readSessionToken(request.headers.cookie, COOKIE);
    };
    context = new Context();
    const store = await openSqliteCredentialStore(
      database,
      new SecretsBox({ masterKey: generateMasterKey() })
    );
    const mount = async (plugin: Parameters<Context['plugin']>[0]) => {
      const fiber = context.plugin(plugin);
      fibers.push(fiber);
      await fiber;
    };
    await mount(createCredentialsPlugin(store));
    await mount(createConnectionsPlugin({ resolveAccountId: async () => accountId }));
    await mount(
      createDeviceConnectorPlugin(
        deviceTrust,
        async (proof) => (await accounts.resolve(proof))?.authentication.accountId ?? null
      )
    );
    await mount(createConnectorPlugin(createInMemoryTestConnector().adapter));
    connections = context.connections.service;
    registerConnectorRoutes(app, {
      connections,
      readToken,
      resolveActor: (request) => actors.get(request) ?? null
    });
    registerConnectionTransportRoutes(app, { connections, accountMerge, readToken });
    await app.ready();
  });

  afterAll(async () => {
    await app?.close().catch(() => undefined);
    for (const fiber of fibers.reverse()) await fiber.dispose();
    await database?.close().catch(() => undefined);
    if (directory) await rm(directory, { recursive: true, force: true });
  });

  it('discovers service and device providers and lists their instances through one registry and endpoint', async () => {
    const service = await connections.connect({
      tenantId,
      userId: userId,
      connectorId: 'test-service',
      visibility: 'personal',
      account: { accountLabel: '研究服务' }
    });
    const catalog = await app.inject({ url: '/api/v1/connectors', headers: cookieAuth });
    expect(catalog.statusCode).toBe(200);
    expect(catalog.json().connectors).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          connectorId: 'devices',
          kind: 'device',
          authentication: 'pairing',
          operations: []
        }),
        expect.objectContaining({ connectorId: 'test-service', kind: 'service' })
      ])
    );
    const response = await app.inject({ url: '/api/v1/connections', headers: cookieAuth });
    expect(response.statusCode).toBe(200);
    expect(response.json().connections).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ connectionId: service.connectionId, kind: 'service' }),
        expect.objectContaining({
          kind: 'device',
          ownerAccountId: accountId,
          grantedOperations: []
        })
      ])
    );
    expect(response.body).not.toContain(LOCAL_DEVICE_KEY);
    expect(response.body).not.toContain(token);
    expect(response.body).not.toContain('test-token');
    await expect(connections.list(tenantId, userId)).rejects.toMatchObject({
      code: 'connector_unauthorized'
    });
    await expect(
      connections.list(tenantId, userId, { token: 'invalid-proof' })
    ).rejects.toMatchObject({ code: 'connector_unauthorized' });
    // A device provider must not break automatic service selection, nor become a service tool.
    expect(
      (await connections.select(tenantId, userId, 'test-service', ['echo'])).connectionId
    ).toBe(service.connectionId);
    expect(connections.personalConnectorOf('devices')).toBeNull();
  });

  it('refuses invitation issuance without any presented token (401, port taxonomy)', async () => {
    const anonymous = await issue();
    expect(anonymous.statusCode).toBe(401);
    expect(anonymous.json().error.code).toBe('DEVICE_AUTH_REQUIRED');
  });

  it('rejects an unsupported pairing purpose at the DTO layer', async () => {
    const response = await issue(cookieAuth, { purpose: 'session-collaboration' });
    expect(response.statusCode).toBe(400);
    expect(response.json().error.code).toBe('INVALID_REQUEST');
  });

  it('enforces the H09 protocol version envelope: explicit unlisted is refused with the supported list before any port call', async () => {
    // A listed version is indistinguishable from an absent one (absent = v1).
    const listed = await issue(cookieAuth, { protocolVersion: 1, purpose: 'device-connect' });
    expect(listed.statusCode).toBe(200);
    expect(listed.json().purpose).toBe('device-connect');

    // Unlisted: refused at the parse gate — the token already validated, so
    // reaching this code with 400 proves the port never issued an invitation.
    const refused = await issue(cookieAuth, { protocolVersion: 9, purpose: 'device-connect' });
    expect(refused.statusCode).toBe(400);
    expect(refused.json().error.code).toBe('connection_version_unsupported');
    expect(refused.json().error.supportedProtocolVersions).toEqual([1]);

    // The refusal body is an error envelope, not an invitation: no `code`
    // field means nothing was issued through the port.
    expect(refused.json().code).toBeUndefined();
  });

  it('issues from the authenticated session, consumes once with the new device key, then refuses reuse', async () => {
    const issued = await issue(cookieAuth, {
      purpose: 'device-connect',
      ttlMs: 600_000,
      maxAttempts: 2
    });
    expect(issued.statusCode).toBe(200);
    const invitation = issued.json();
    expect(invitation.purpose).toBe('device-connect');
    expect(invitation.maxAttempts).toBe(2);
    expect(typeof invitation.code).toBe('string');
    expect(invitation.code.length).toBeGreaterThan(0);

    // The new device has no session: no cookie, no bearer — the invitation
    // code and the locally generated key ARE the proof.
    const consumed = await app.inject({
      method: 'POST',
      url: '/api/v1/connectors/devices/pairing/consume',
      headers: { host: HOST },
      payload: {
        code: invitation.code,
        deviceKey: NEW_DEVICE_KEY,
        metadata: { ip: '192.168.1.9', userAgent: 'edge-device' }
      }
    });
    expect(consumed.statusCode).toBe(200);
    // The invitation binds to the INVITING account.
    expect(consumed.json().accountId).toBe(accountId);
    expect(consumed.json().generation).toBe(1);

    const replay = await app.inject({
      method: 'POST',
      url: '/api/v1/connectors/devices/pairing/consume',
      headers: { host: HOST },
      payload: {
        code: invitation.code,
        deviceKey: 'kdk-other-1111111111111111',
        metadata: { ip: null, userAgent: null }
      }
    });
    expect(replay.statusCode).toBe(403);
    expect(replay.json().error.code).toBe('PAIRING_ALREADY_USED');
  });

  it('revokes an outstanding invitation; a later consume is refused as revoked', async () => {
    const issued = await issue(cookieAuth);
    const { invitationId, code } = issued.json();

    const revoked = await app.inject({
      method: 'POST',
      url: '/api/v1/connectors/devices/pairing/invitations/revoke',
      headers: cookieAuth,
      payload: { invitationId }
    });
    expect(revoked.statusCode).toBe(204);

    const consumed = await app.inject({
      method: 'POST',
      url: '/api/v1/connectors/devices/pairing/consume',
      headers: { host: HOST },
      payload: {
        code,
        deviceKey: 'kdk-late-2222222222222222',
        metadata: { ip: null, userAgent: null }
      }
    });
    expect(consumed.statusCode).toBe(403);
    expect(consumed.json().error.code).toBe('PAIRING_REVOKED');
  });

  it('reports credential status for the paired key and null for unknown keys', async () => {
    const known = await app.inject({
      method: 'POST',
      url: '/api/v1/connectors/devices/credentials/status',
      headers: { host: HOST },
      payload: { deviceKey: NEW_DEVICE_KEY }
    });
    expect(known.statusCode).toBe(200);
    const status = known.json();
    expect(status.state).toBe('eligible');
    expect(status.accountId).toBe(accountId);

    // Unknown key: null with 200 — indistinguishable from any other miss.
    const unknown = await app.inject({
      method: 'POST',
      url: '/api/v1/connectors/devices/credentials/status',
      headers: { host: HOST },
      payload: { deviceKey: 'kdk-nobody-9999999999999999' }
    });
    expect(unknown.statusCode).toBe(200);
    expect(unknown.json()).toBeNull();
  });

  it('rotates the local device credential to the next generation', async () => {
    const rotated = await app.inject({
      method: 'POST',
      url: '/api/v1/connectors/devices/credentials/rotate',
      headers: cookieAuth,
      payload: { nextDeviceKey: NEXT_LOCAL_KEY }
    });
    expect(rotated.statusCode).toBe(200);
    expect(rotated.json().generation).toBe(2);
    expect(rotated.json().retiredGeneration).toBe(1);

    const status = await app.inject({
      method: 'POST',
      url: '/api/v1/connectors/devices/credentials/status',
      headers: { host: HOST },
      payload: { deviceKey: NEXT_LOCAL_KEY }
    });
    expect(status.statusCode).toBe(200);
    expect(status.json().state).toBe('eligible');
    expect(status.json().generation).toBe(2);

    // 03b rotation leg: the device credential is its own proof. The outbound
    // enrollment flow holds only the key the target issued — never an `acs_`
    // account session — so this same route must rotate when the CURRENT key
    // is the presented Bearer proof (identity's credential twin). The session
    // proof above and this one share one atomic swap.
    const byCredential = await app.inject({
      method: 'POST',
      url: '/api/v1/connectors/devices/credentials/rotate',
      headers: { host: HOST, authorization: `Bearer ${NEXT_LOCAL_KEY}` },
      payload: { nextDeviceKey: NEXT_GENERATION_KEY }
    });
    expect(byCredential.statusCode).toBe(200);
    expect(byCredential.json().generation).toBe(3);
    expect(byCredential.json().retiredGeneration).toBe(2);

    // The retired key is dead: a replay is the generic 401, never a second
    // swap — rotation cannot renew itself silently.
    const replay = await app.inject({
      method: 'POST',
      url: '/api/v1/connectors/devices/credentials/rotate',
      headers: { host: HOST, authorization: `Bearer ${NEXT_LOCAL_KEY}` },
      payload: { nextDeviceKey: 'kdk-replay-0123456789' }
    });
    expect(replay.statusCode).toBe(401);
    expect(replay.json().error.code).toBe('DEVICE_AUTH_REQUIRED');
  });

  it('leases and releases a connection; a wrong token never leases', async () => {
    const leased = await app.inject({
      method: 'POST',
      url: '/api/v1/connectors/devices/lease',
      headers: { host: HOST, authorization: `Bearer ${token}` },
      payload: { connectionId: 'conn-thin-1' }
    });
    expect(leased.statusCode).toBe(200);
    expect(leased.json().leased).toBe(true);

    // Bad presented proof: the port answers false — it never fabricates
    // liveness and never leaks which part failed.
    const forged = await app.inject({
      method: 'POST',
      url: '/api/v1/connectors/devices/lease',
      headers: { host: HOST, authorization: 'Bearer acs_forged-token-value' },
      payload: { connectionId: 'conn-thin-2' }
    });
    expect(forged.statusCode).toBe(200);
    expect(forged.json().leased).toBe(false);

    const released = await app.inject({
      method: 'POST',
      url: '/api/v1/connectors/devices/release',
      headers: { host: HOST, authorization: `Bearer ${token}` },
      payload: { connectionId: 'conn-thin-1' }
    });
    expect(released.statusCode).toBe(204);
  });

  it('refuses a same-account merge proposal from real proofs (I04/I14 taxonomy)', async () => {
    const proposed = await app.inject({
      method: 'POST',
      url: '/api/v1/account-merges',
      headers: cookieAuth,
      payload: {
        sourceProof: { token },
        targetProof: { token },
        note: 'self merge must be refused'
      }
    });
    expect(proposed.statusCode).toBe(400);
    expect(proposed.json().error.code).toBe('MERGE_SAME_ACCOUNT');
  });

  it('answers unknown plans and ids without leaking existence', async () => {
    const missing = await app.inject({
      method: 'GET',
      url: '/api/v1/account-merges/plan-does-not-exist',
      headers: cookieAuth
    });
    expect(missing.statusCode).toBe(404);
    expect(missing.json().error.code).toBe('MERGE_PLAN_NOT_FOUND');

    const unresolved = await app.inject({
      method: 'GET',
      url: '/api/v1/account-merges/resolve/acc-never-merged',
      headers: cookieAuth
    });
    expect(unresolved.statusCode).toBe(200);
    expect(unresolved.json().resolution).toBeNull();
  });

  it('validates bodies against the strict DTOs', async () => {
    const noMetadata = await app.inject({
      method: 'POST',
      url: '/api/v1/connectors/devices/pairing/consume',
      headers: { host: HOST },
      payload: { code: 'x', deviceKey: 'y' }
    });
    expect(noMetadata.statusCode).toBe(400);
    expect(noMetadata.json().error.code).toBe('INVALID_REQUEST');

    const extraMember = await app.inject({
      method: 'POST',
      url: '/api/v1/connectors/devices/lease',
      headers: { host: HOST, authorization: `Bearer ${token}` },
      payload: { connectionId: 'c1', secretStash: true }
    });
    expect(extraMember.statusCode).toBe(400);
  });
});
