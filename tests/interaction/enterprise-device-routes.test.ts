import { afterEach, describe, expect, it } from 'vitest';
import Fastify, { type FastifyInstance } from 'fastify';
import type { Pool } from 'pg';
import { newEntityId } from '@keeco/ids';
import { InMemoryEnterpriseDeviceStore } from '@keeco/interaction-node';
import type { SessionPrincipal } from '../../apps/api/src/session-auth.js';
import { registerInteractionEnterpriseDeviceRoutes } from '../../apps/api/src/interaction-enterprise-devices.js';

interface NodeCredentialRow {
  nodeId: string;
  accountId: string;
  revokedAt: string | null;
}

function createRouteFixture(credentials: NodeCredentialRow[]) {
  const orgId = newEntityId();
  const otherOrgId = newEntityId();
  const adminUserId = newEntityId();
  const memberUserId = newEntityId();
  const adminAccountId = newEntityId();
  const memberAccountId = newEntityId();
  const otherAccountId = newEntityId();

  const pool = {
    query: async (sql: string, params: unknown[] = []) => {
      if (sql.includes('FROM identity_tenants')) {
        return params[0] === orgId
          ? { rows: [{ kind: 'organization', status: 'active', sso_required: false }], rowCount: 1 }
          : { rows: [], rowCount: 0 };
      }
      if (sql.includes('FROM identity_account_memberships')) {
        const isAdmin =
          params[0] === adminAccountId && params[1] === adminUserId && params[2] === orgId;
        return isAdmin ? { rows: [{ '?column?': 1 }], rowCount: 1 } : { rows: [], rowCount: 0 };
      }
      if (sql.includes('FROM interaction_node_credentials')) {
        if (sql.includes('ANY(')) {
          const nodeIds = params[0] as string[];
          const rows = credentials
            .filter((row) => row.revokedAt === null && nodeIds.includes(row.nodeId))
            .map((row) => ({ node_id: row.nodeId }));
          return { rows, rowCount: rows.length };
        }
        const [nodeId, accountId] = params;
        const match = credentials.find(
          (row) => row.nodeId === nodeId && row.accountId === accountId
        );
        return match
          ? { rows: [{ revoked_at: match.revokedAt }], rowCount: 1 }
          : { rows: [], rowCount: 0 };
      }
      throw new Error(`Unexpected SQL in test fixture: ${sql}`);
    }
  } as unknown as Pool;

  const store = new InMemoryEnterpriseDeviceStore();
  let principal: SessionPrincipal | null = null;
  const app = Fastify({ logger: false });
  app.decorateRequest('sessionPrincipal', null);
  app.addHook('onRequest', async (request) => {
    request.sessionPrincipal = principal;
  });
  registerInteractionEnterpriseDeviceRoutes(app, {
    pool,
    store,
    contextsOfAccount: async (accountId) =>
      accountId === adminAccountId
        ? [
            { tenantId: orgId, name: 'Acme Org', kind: 'organization' },
            { tenantId: otherOrgId, name: 'Other Org', kind: 'organization' }
          ]
        : accountId === memberAccountId
          ? [{ tenantId: orgId, name: 'Acme Org', kind: 'organization' }]
          : []
  });

  const asPrincipal = (userId: string, accountId: string): SessionPrincipal =>
    ({ user: { id: userId, tenantId: orgId }, accountId }) as unknown as SessionPrincipal;

  return {
    app,
    store,
    orgId,
    otherOrgId,
    adminAccountId,
    memberAccountId,
    otherAccountId,
    setAdmin: () => {
      principal = asPrincipal(adminUserId, adminAccountId);
    },
    setMember: () => {
      principal = asPrincipal(memberUserId, memberAccountId);
    }
  };
}

describe('enterprise device registration node ownership & revocation checks', () => {
  const apps: FastifyInstance[] = [];

  afterEach(async () => {
    while (apps.length > 0) {
      await apps
        .pop()!
        .close()
        .catch(() => undefined);
    }
  });

  it('rejects foreign-owned and unknown nodes with indistinguishable 404 node_not_found', async () => {
    const foreignNodeId = newEntityId();
    const unknownNodeId = newEntityId();
    const credentials: NodeCredentialRow[] = [];
    const fixture = createRouteFixture(credentials);
    apps.push(fixture.app);
    credentials.push({
      nodeId: foreignNodeId,
      accountId: fixture.otherAccountId,
      revokedAt: null
    });
    await fixture.app.ready();

    fixture.setAdmin();
    const foreignRes = await fixture.app.inject({
      method: 'POST',
      url: '/api/v1/interactions/enterprise-devices',
      payload: { nodeId: foreignNodeId, label: 'foreign-device' }
    });
    expect(foreignRes.statusCode).toBe(404);
    expect(foreignRes.json().error.code).toBe('node_not_found');

    const unknownRes = await fixture.app.inject({
      method: 'POST',
      url: '/api/v1/interactions/enterprise-devices',
      payload: { nodeId: unknownNodeId, label: 'unknown-device' }
    });
    expect(unknownRes.statusCode).toBe(404);
    expect(unknownRes.json().error.code).toBe('node_not_found');
    expect(unknownRes.json().error.message).toBe(foreignRes.json().error.message);

    // Neither rejected node was persisted or exposed to organization members.
    expect(await fixture.store.listActive([fixture.orgId])).toEqual([]);
    fixture.setMember();
    const discovery = await fixture.app.inject({
      method: 'GET',
      url: '/api/v1/interactions/enterprise-devices'
    });
    expect(discovery.statusCode).toBe(200);
    expect(discovery.json().devices).toEqual([]);
  });

  it('rejects a revoked node owned by the calling admin with 409 node_revoked', async () => {
    const revokedNodeId = newEntityId();
    const credentials: NodeCredentialRow[] = [];
    const fixture = createRouteFixture(credentials);
    apps.push(fixture.app);
    credentials.push({
      nodeId: revokedNodeId,
      accountId: fixture.adminAccountId,
      revokedAt: new Date().toISOString()
    });
    await fixture.app.ready();

    fixture.setAdmin();
    const res = await fixture.app.inject({
      method: 'POST',
      url: '/api/v1/interactions/enterprise-devices',
      payload: { nodeId: revokedNodeId, label: 'retired-device' }
    });
    expect(res.statusCode).toBe(409);
    expect(res.json().error.code).toBe('node_revoked');
    expect(await fixture.store.listActive([fixture.orgId])).toEqual([]);
  });

  it('allows registering an active node paired to the calling admin account', async () => {
    const ownNodeId = newEntityId();
    const credentials: NodeCredentialRow[] = [];
    const fixture = createRouteFixture(credentials);
    apps.push(fixture.app);
    credentials.push({
      nodeId: ownNodeId,
      accountId: fixture.adminAccountId,
      revokedAt: null
    });
    await fixture.app.ready();

    fixture.setAdmin();
    const created = await fixture.app.inject({
      method: 'POST',
      url: '/api/v1/interactions/enterprise-devices',
      payload: { nodeId: ownNodeId, label: 'corp-lab-1' }
    });
    expect(created.statusCode).toBe(201);
    expect(created.json().device.nodeId).toBe(ownNodeId);

    const dup = await fixture.app.inject({
      method: 'POST',
      url: '/api/v1/interactions/enterprise-devices',
      payload: { nodeId: ownNodeId }
    });
    expect(dup.statusCode).toBe(409);
    expect(dup.json().error.code).toBe('duplicate_node');

    fixture.setMember();
    const discovery = await fixture.app.inject({
      method: 'GET',
      url: '/api/v1/interactions/enterprise-devices'
    });
    expect(discovery.statusCode).toBe(200);
    expect(discovery.json().devices.map((d: { nodeId: string }) => d.nodeId)).toEqual([ownNodeId]);
    expect(discovery.json().devices[0]).toMatchObject({ credentialActive: true });
  });

  it('hides a registration whose node credential was revoked from members and flags it for the managing admin', async () => {
    const deadNodeId = newEntityId();
    const otherTenantNodeId = newEntityId();
    const credentials: NodeCredentialRow[] = [];
    const fixture = createRouteFixture(credentials);
    apps.push(fixture.app);
    const dead: NodeCredentialRow = {
      nodeId: deadNodeId,
      accountId: fixture.adminAccountId,
      revokedAt: null
    };
    const otherTenant: NodeCredentialRow = {
      nodeId: otherTenantNodeId,
      accountId: fixture.adminAccountId,
      revokedAt: null
    };
    credentials.push(dead, otherTenant);
    await fixture.app.ready();
    // Registered while the credentials were active, revoked afterwards.
    await fixture.store.register({
      tenantId: fixture.orgId,
      nodeId: deadNodeId,
      createdByAccountId: fixture.adminAccountId
    });
    await fixture.store.register({
      tenantId: fixture.otherOrgId,
      nodeId: otherTenantNodeId,
      createdByAccountId: fixture.adminAccountId
    });
    dead.revokedAt = new Date().toISOString();
    otherTenant.revokedAt = new Date().toISOString();

    fixture.setMember();
    const member = await fixture.app.inject({
      method: 'GET',
      url: '/api/v1/interactions/enterprise-devices'
    });
    expect(member.statusCode).toBe(200);
    expect(member.json().devices).toEqual([]);

    fixture.setAdmin();
    const admin = await fixture.app.inject({
      method: 'GET',
      url: '/api/v1/interactions/enterprise-devices'
    });
    expect(admin.json().manageableTenantId).toBe(fixture.orgId);
    // Only the dead row this admin can revoke is surfaced, flagged.
    expect(admin.json().devices).toMatchObject([
      { nodeId: deadNodeId, tenantId: fixture.orgId, credentialActive: false }
    ]);

    const revoked = await fixture.app.inject({
      method: 'DELETE',
      url: `/api/v1/interactions/enterprise-devices/${deadNodeId}`
    });
    expect(revoked.statusCode).toBe(200);
    expect(await fixture.store.listActive([fixture.orgId])).toEqual([]);
  });
});
