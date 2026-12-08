import { afterEach, describe, expect, it } from 'vitest';
import Fastify from 'fastify';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createServer } from 'node:http';
import { once } from 'node:events';
import { SqliteDatabase } from '@keeco/storage';
import {
  McpInputDecisionMailbox,
  openSqliteInstalledMcpStore,
  mcpRuntimeCapabilityStatement,
  type McpConnectionInfo
} from '@keeco/protocol-mcp';
import { registerMcpAdminRoutes } from '../apps/api/src/mcp-admin.js';
import {
  childHost,
  connection,
  httpFixture,
  invocation,
  runtime
} from './fixtures/mcp-host/helpers.js';
import {
  activate,
  actor,
  approveConnection,
  COMPONENT_ID,
  harness,
  installPackage,
  buildSupply,
  loopbackPeer,
  principal,
  OPERATOR_SECRET
} from './fixtures/mcp-installed/helpers.js';

const cleanup: Array<() => Promise<unknown>> = [];
afterEach(async () => {
  for (const close of cleanup.splice(0).reverse()) await close();
});

describe('installed MCP automatic negotiation', () => {
  it.each([false, true])('negotiates HTTP with a legacy-only peer: %s', async (legacyOnly) => {
    const peer = await httpFixture('normal', legacyOnly);
    cleanup.push(peer.close);
    const observed: McpConnectionInfo[] = [];
    const client = runtime(
      { ...connection(peer.url), profile: 'auto' },
      {
        onConnection: async (info) => {
          observed.push(info);
        }
      }
    );
    cleanup.push(() => client.close());
    expect(await client.listTools(invocation, 'connection')).not.toHaveLength(0);
    expect(observed).toHaveLength(1);
    expect(observed[0]?.protocolVersion).toBe(legacyOnly ? '2025-11-25' : '2026-07-28');
    expect(observed[0]?.server.name).toBeTruthy();
    expect(peer.wire[0]?.body.method).toBe('server/discover');
    expect(peer.wire.some((entry) => entry.body.method === 'initialize')).toBe(legacyOnly);
  });

  it('does not fall back when a modern version is explicitly pinned', async () => {
    const peer = await httpFixture('normal', true);
    cleanup.push(peer.close);
    const client = runtime({ ...connection(peer.url), profile: '2026-07-28' });
    cleanup.push(() => client.close());
    await expect(client.listTools(invocation, 'connection')).rejects.toThrow();
    expect(peer.wire.some((entry) => entry.body.method === 'initialize')).toBe(false);
  });

  it.each([
    { status: 401, reason: 'mcp_authentication_failed', challenge: 'Bearer' },
    { status: 403, reason: 'mcp_access_denied', challenge: 'Bearer error="insufficient_scope"' },
    { status: 404, reason: 'mcp_endpoint_invalid' },
    { status: 503, reason: 'mcp_service_unavailable' }
  ])(
    'records a safe activation diagnosis for HTTP $status',
    async ({ status, reason, challenge }) => {
      const server = createServer((request, response) => {
        request.resume();
        response.writeHead(status, {
          'Content-Type': 'application/json',
          ...(challenge && { 'WWW-Authenticate': challenge })
        });
        response.end(JSON.stringify({ error: 'private upstream details' }));
      });
      server.listen(0, '127.0.0.1');
      await once(server, 'listening');
      cleanup.push(() => new Promise<void>((resolve) => server.close(() => resolve())));
      const address = server.address();
      if (!address || typeof address === 'string') throw new Error('No loopback port');
      const url = `http://127.0.0.1:${address.port}/mcp`;
      const h = harness();
      cleanup.push(() => h.owner.close());
      const { row, revision } = await installPackage(h, buildSupply(url));
      await approveConnection(h, row, revision, url);
      const installation = await h.service.enable(actor, row.id, row.controlVersion);
      expect(installation.observedState).toBe('failed');
      const snapshot = await h.service.inspect(actor, row.id);
      expect(snapshot.control.acquisitions).toMatchObject([
        { componentId: COMPONENT_ID, failure: reason }
      ]);
      expect(JSON.stringify(snapshot)).not.toContain('private upstream details');
    }
  );

  it.each(['stdio', 'legacy-only', 'legacy-silent'])(
    'negotiates %s in the single host-owned child',
    async (mode) => {
      const owned = childHost(mode);
      const client = runtime(
        {
          ...connection('http://unused'),
          profile: 'auto',
          transport: {
            kind: 'stdio',
            executableId: 'fixture',
            isolationProfile: 'trusted-first-party-test'
          }
        },
        { host: owned.host }
      );
      cleanup.push(() => client.close());
      expect(await client.listTools(invocation, 'connection')).not.toHaveLength(0);
      expect(owned.spawned).toBe(1);
    }
  );

  it('always saves automatic negotiation, including requests from clients that still submit pins', async () => {
    const peer = await loopbackPeer();
    cleanup.push(peer.close);
    const h = harness();
    cleanup.push(() => h.owner.close());
    const { revision, row } = await installPackage(h, buildSupply(peer.url));
    const automatic = await approveConnection(h, row, revision, peer.url);
    expect(automatic.profile).toBe('auto');
    const pinned = await approveConnection(h, row, revision, peer.url, {
      expectedRevision: automatic.revision,
      profile: '2025-11-25'
    });
    expect(pinned.profile).toBe('auto');
    const unchanged = await approveConnection(h, row, revision, peer.url, {
      expectedRevision: pinned.revision
    });
    expect(unchanged.profile).toBe('auto');
    const switched = await approveConnection(h, row, revision, peer.url, {
      expectedRevision: unchanged.revision,
      profile: 'auto',
      headers: {},
      preserveCredentials: true
    });
    expect(switched.profile).toBe('auto');
    expect(switched.credentialMethod).toBe('bearer');
  });

  it('uses automatic negotiation for historical pins without changing their approval identity or credentials', async () => {
    const peer = await loopbackPeer();
    cleanup.push(peer.close);
    const h = harness();
    cleanup.push(() => h.owner.close());
    const { row, revision } = await installPackage(h, buildSupply(peer.url));
    const approval = await approveConnection(h, row, revision, peer.url);
    // Reproduce a durable approval written before automatic negotiation became mandatory.
    const previous = await h.installedStore.transact(actor.tenantId, (state) => {
      state.approvals[0]!.profile = '2025-06-18';
      return state.approvals[0]!;
    });
    await h.service.enable(actor, row.id, row.controlVersion);
    const state = await h.installedStore.transact(actor.tenantId, (value) => value);
    expect(state.bindings[0]?.connectionInfo?.protocolVersion).toBe('2026-07-28');
    expect(state.approvals[0]).toMatchObject({
      id: approval.id,
      revision: approval.revision,
      sealedHeaders: previous.sealedHeaders
    });
    expect(peer.authorizations.filter(Boolean).every((value) => value === OPERATOR_SECRET)).toBe(
      true
    );
  });

  it('returns actual handshake facts through the management API without exposing credentials', async () => {
    const peer = await loopbackPeer();
    cleanup.push(peer.close);
    const h = harness();
    cleanup.push(() => h.owner.close());
    const { row, revision } = await installPackage(h, buildSupply(peer.url));
    const app = Fastify();
    cleanup.push(() => app.close());
    registerMcpAdminRoutes(app, {
      owner: h.owner,
      store: h.installedStore,
      decisions: new McpInputDecisionMailbox(),
      workspaceId: principal.workspaceId,
      resolveActor: () => ({ tenantId: actor.tenantId, userId: actor.subjectId }),
      hasPermission: async () => true,
      capabilities: mcpRuntimeCapabilityStatement
    });
    const saved = await app.inject({
      method: 'POST',
      url: '/api/v1/mcp/approvals',
      payload: {
        installationId: row.id,
        componentId: COMPONENT_ID,
        packageDigest: revision.digest,
        expectedRevision: null,
        url: peer.url,
        addresses: ['127.0.0.1'],
        allowPrivateNetwork: true,
        profile: 'auto',
        headers: { Authorization: OPERATOR_SECRET }
      }
    });
    expect(saved.statusCode).toBe(201);
    await h.service.enable(actor, row.id, row.controlVersion);
    const response = await app.inject({ url: '/api/v1/mcp/approvals?installationId=' + row.id });
    expect(response.statusCode).toBe(200);
    expect(response.json().data[0]).toMatchObject({
      profile: 'auto',
      componentId: COMPONENT_ID,
      connectionInfo: {
        protocolVersion: '2026-07-28',
        server: { name: 'installed-mcp-fixture' },
        connectedAt: expect.any(String)
      }
    });
    expect(response.json().data[0].sealedHeaders).toBeUndefined();
  });

  it('retains automatic policy and actual handshake facts across SQLite reopen', async () => {
    const root = await mkdtemp(join(tmpdir(), 'keeco-mcp-auto-'));
    cleanup.push(() => rm(root, { recursive: true, force: true }));
    let db = await SqliteDatabase.open(join(root, 'test.sqlite'));
    cleanup.push(() => db.close());
    const peer = await loopbackPeer();
    cleanup.push(peer.close);
    let store = await openSqliteInstalledMcpStore(db);
    const h = harness({ installedStore: store });
    cleanup.push(() => h.owner.close());
    await activate(h, peer);
    const before = await store.transact(
      actor.tenantId,
      (state) => state.bindings[0]!.connectionInfo
    );
    await h.owner.close();
    await db.close();
    db = await SqliteDatabase.open(join(root, 'test.sqlite'));
    store = await openSqliteInstalledMcpStore(db);
    const persisted = await store.transact(actor.tenantId, (state) => state);
    expect(persisted.approvals[0]?.profile).toBe('auto');
    expect(persisted.bindings[0]?.connectionInfo).toEqual(before);
    expect(before?.protocolVersion).toBe('2026-07-28');
  });

  it('redacts an outbound credential echoed in peer handshake metadata', async () => {
    const peer = await loopbackPeer(OPERATOR_SECRET);
    cleanup.push(peer.close);
    const h = harness();
    cleanup.push(() => h.owner.close());
    await activate(h, peer);
    const info = await h.installedStore.transact(
      actor.tenantId,
      (state) => state.bindings[0]?.connectionInfo
    );
    expect(info?.server.name).toBe('[REDACTED]');
  });
});
