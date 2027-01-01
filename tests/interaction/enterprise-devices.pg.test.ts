import { randomBytes } from 'node:crypto';
import { existsSync } from 'node:fs';
import { resolve } from 'node:path';
import { dropTestSchema, migrateTestSchema } from '../helpers/bounded-test-database.js';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import Fastify, { type FastifyInstance } from 'fastify';
import type { Pool } from 'pg';
import { loadConfig } from '@keeco/config';
import { createPool, postgresEngine } from '@keeco/storage';
import { SqlIdentityStore, enterpriseContextsOfAccount, hashPassword } from '@keeco/identity';
import { SqlEnterpriseDeviceStore } from '@keeco/interaction-node';
import { newEntityId } from '@keeco/ids';
import type { SessionPrincipal } from '../../apps/api/src/session-auth.js';
import { registerInteractionEnterpriseDeviceRoutes } from '../../apps/api/src/interaction-enterprise-devices.js';

/**
 * WP12 step 1 设备 overlay PG truth — the enterprise device registry against
 * the REAL migrated identity tables and the 0267 DDL in a throwaway schema.
 *
 * A23 lives here in the exact production shape: discovery's entitlement is
 * the account's LIVE memberships (linked + active user + active non-SSO
 * organization/team tenant), so a leave, an SSO flag or a revocation drops
 * the device from the next read with no cache — while the account row, the
 * node credential domain and personal devices are untouched (registering an
 * enterprise device never writes identity or pairing rows). Union semantics:
 * the same node under two of the caller's enterprises lists twice with the
 * tenant named — a capability grant, not an ambiguous alias.
 */

const databaseConfig = resolve('.local/test-database.yaml');
const describePg = existsSync(databaseConfig) ? describe : describe.skip;

const hex = randomBytes(5).toString('hex');
const schema = `ent_devices_${hex}`;
const ORG_A = `dev-org-a-${hex}`;
const ORG_B = `dev-org-b-${hex}`;
const HOME = `dev-home-${hex}`;
const ORG_ADMIN_ID = `dev-admin-${hex}`;
const ORG_MEMBER_ID = `dev-member-${hex}`;
const ORG_B_MEMBER_ID = `dev-b-member-${hex}`;
const PERSONAL_ID = `dev-personal-${hex}`;

describePg('enterprise device overlay (WP12 step 1 设备, A23)', () => {
  let pool: Pool;
  let store: SqlEnterpriseDeviceStore;
  let server: FastifyInstance;
  let memberAccount = '';
  let adminAccount = '';
  let principal: SessionPrincipal | null;

  const seedNodeCredential = async (
    nodeId: string,
    accountId: string,
    revokedAt: Date | null = null
  ) => {
    await pool.query(
      `INSERT INTO interaction_node_credentials
         (node_id, account_id, device_id, kinds, providers, authority_domain,
          secret_digest, sealed_secret, revoked_at, revocation_reason, created_at, updated_at)
       VALUES ($1, $2, $3, '["browser"]', '["playwright"]', 'test.keeco.local',
               $4, $5, $6, $7, now(), now())`,
      [
        nodeId,
        accountId,
        `device-${nodeId.slice(0, 8)}`,
        randomBytes(32).toString('hex'),
        'sealed-test-secret',
        revokedAt,
        revokedAt ? 'revoked-in-test' : null
      ]
    );
  };

  const asPrincipal = (
    user: { id: string; tenantId: string } | null,
    accountId: string
  ): SessionPrincipal | null =>
    user ? ({ user, accountId } as unknown as SessionPrincipal) : null;

  beforeAll(async () => {
    const loaded = await loadConfig(databaseConfig);
    if (!loaded.database) throw new Error('Integration database is not configured');
    pool = createPool({ ...loaded.database, schema }, () => {});
    await migrateTestSchema(pool, schema);

    const identities = new SqlIdentityStore(postgresEngine(pool, { detached: true }));
    const passwordHash = await hashPassword('ent-devices-password-123');
    await identities.createUser({
      id: ORG_ADMIN_ID,
      tenantId: ORG_A,
      email: `${ORG_ADMIN_ID}@example.test`,
      displayName: 'Org Admin',
      roles: ['tenant_admin'],
      passwordHash
    });
    await identities.createUser({
      id: ORG_MEMBER_ID,
      tenantId: ORG_A,
      email: `${ORG_MEMBER_ID}@example.test`,
      displayName: 'Org Member',
      roles: [],
      passwordHash
    });
    await identities.createUser({
      id: ORG_B_MEMBER_ID,
      tenantId: ORG_B,
      email: `${ORG_B_MEMBER_ID}@example.test`,
      displayName: 'OrgB Member',
      roles: [],
      passwordHash
    });
    await identities.createUser({
      id: PERSONAL_ID,
      tenantId: HOME,
      email: `${PERSONAL_ID}@example.test`,
      displayName: 'Personal Owner',
      roles: [],
      passwordHash
    });
    // The unified member: ONE account holding both organization memberships
    // (the account-directory re-pointing pattern) — joining changed neither
    // the account id nor the personal data.
    memberAccount = (
      await pool.query<{ account_id: string }>(
        'SELECT account_id FROM identity_account_memberships WHERE user_id=$1',
        [PERSONAL_ID]
      )
    ).rows[0]!.account_id;
    adminAccount = (
      await pool.query<{ account_id: string }>(
        'SELECT account_id FROM identity_account_memberships WHERE user_id=$1',
        [ORG_ADMIN_ID]
      )
    ).rows[0]!.account_id;
    await pool.query(
      'UPDATE identity_account_memberships SET account_id=$1 WHERE user_id IN ($2,$3)',
      [memberAccount, ORG_MEMBER_ID, ORG_B_MEMBER_ID]
    );
    await pool.query("UPDATE identity_tenants SET kind='personal' WHERE id=$1", [HOME]);

    store = new SqlEnterpriseDeviceStore(postgresEngine(pool, { detached: true }));
    const contextsOfAccount = (accountId: string) => enterpriseContextsOfAccount(pool, accountId);
    server = Fastify({ logger: false });
    server.decorateRequest('sessionPrincipal', null);
    server.addHook('onRequest', async (request) => {
      request.sessionPrincipal = principal;
    });
    registerInteractionEnterpriseDeviceRoutes(server, { pool, store, contextsOfAccount });
    await server.ready();
  }, 300_000);

  afterAll(async () => {
    await server?.close().catch(() => undefined);
    if (pool) {
      try {
        await dropTestSchema(pool, schema);
      } finally {
        await pool.end();
      }
    }
  });

  it('registry DDL: duplicate ACTIVE node refuses; revocation keeps history; re-register is a fresh row', async () => {
    const node = newEntityId();
    const first = await store.register({
      tenantId: ORG_A,
      nodeId: node,
      label: 'lab-mini',
      createdByAccountId: adminAccount
    });
    expect(first.registered).toBe(true);
    const duplicate = await store.register({
      tenantId: ORG_A,
      nodeId: node,
      createdByAccountId: adminAccount
    });
    expect(duplicate).toEqual({ registered: false, reason: 'duplicate_node' });

    const revoked = await store.revoke({ tenantId: ORG_A, nodeId: node });
    expect(revoked?.revokedAt).not.toBeNull();
    expect(await store.listActive([ORG_A])).toHaveLength(0);

    const reRegistered = await store.register({
      tenantId: ORG_A,
      nodeId: node,
      createdByAccountId: adminAccount
    });
    expect(reRegistered.registered).toBe(true);
    const all = await store.list(ORG_A);
    expect(all.filter((row) => row.nodeId === node)).toHaveLength(2);
    expect(all.filter((row) => row.revokedAt === null)).toHaveLength(1);
    await store.revoke({ tenantId: ORG_A, nodeId: node });
  });

  it('union semantics: the same node under two of the caller enterprises lists twice — a grant, not an ambiguity', async () => {
    const shared = newEntityId();
    await seedNodeCredential(shared, memberAccount);
    await store.register({
      tenantId: ORG_A,
      nodeId: shared,
      label: 'org-a-pool-1',
      createdByAccountId: adminAccount
    });
    await store.register({
      tenantId: ORG_B,
      nodeId: shared,
      label: 'org-b-pool-1',
      createdByAccountId: adminAccount
    });
    principal = asPrincipal({ id: ORG_MEMBER_ID, tenantId: ORG_A }, memberAccount);
    const discovery = await server.inject({
      method: 'GET',
      url: '/api/v1/interactions/enterprise-devices'
    });
    expect(discovery.statusCode).toBe(200);
    const rows = discovery.json().devices as Array<{
      nodeId: string;
      tenantId: string;
      tenantName: string;
    }>;
    const sharedRows = rows.filter((row) => row.nodeId === shared);
    expect(sharedRows).toHaveLength(2);
    expect(sharedRows.map((row) => row.tenantId).sort()).toEqual([ORG_A, ORG_B].sort());
    // The tenant is named so a human can tell the two grants apart.
    expect(sharedRows.every((row) => row.tenantName.length > 0)).toBe(true);
    await store.revoke({ tenantId: ORG_A, nodeId: shared });
    await store.revoke({ tenantId: ORG_B, nodeId: shared });
  });

  it('only manages the signed enterprise and the exact selected device registration', async () => {
    const nodeId = newEntityId();
    await seedNodeCredential(nodeId, adminAccount);
    const url = '/api/v1/interactions/enterprise-devices';
    principal = asPrincipal({ id: ORG_ADMIN_ID, tenantId: ORG_A }, adminAccount);
    expect((await server.inject({ method: 'GET', url })).json().manageableTenantId).toBe(ORG_A);
    expect(
      (await server.inject({ method: 'POST', url, payload: { nodeId, expectedTenantId: ORG_B } }))
        .statusCode
    ).toBe(403);
    const own = await server.inject({
      method: 'POST',
      url,
      payload: { nodeId, expectedTenantId: ORG_A }
    });
    expect(own.statusCode).toBe(201);
    const firstId = own.json().device.id;
    const foreign = await store.register({
      tenantId: ORG_B,
      nodeId,
      createdByAccountId: adminAccount
    });
    if (!foreign.registered) throw new Error('foreign registration missing');
    const remove = (id: string) =>
      server.inject({ method: 'DELETE', url: url + '/' + nodeId, query: { registrationId: id } });
    expect((await remove(foreign.record.id)).statusCode).toBe(404);
    expect(
      (await store.listActive([ORG_A, ORG_B])).filter((row) => row.nodeId === nodeId)
    ).toHaveLength(2);
    expect((await remove(firstId)).statusCode).toBe(200);
    expect((await server.inject({ method: 'POST', url, payload: { nodeId } })).statusCode).toBe(
      201
    );
    expect((await remove(firstId)).statusCode).toBe(404);
    expect(
      (await store.listActive([ORG_A, ORG_B])).filter((row) => row.nodeId === nodeId)
    ).toHaveLength(2);
    principal = asPrincipal({ id: ORG_ADMIN_ID, tenantId: ORG_A }, memberAccount);
    expect((await server.inject({ method: 'GET', url })).json().manageableTenantId).toBeNull();
    expect((await server.inject({ method: 'DELETE', url: url + '/' + nodeId })).statusCode).toBe(
      403
    );
    await store.revoke({ tenantId: ORG_A, nodeId });
    await store.revoke({ tenantId: ORG_B, nodeId });
  });

  it('registration is a collective-tenant tenant_admin act; discovery is member-scoped; revocation is immediate', async () => {
    const node = newEntityId();
    await seedNodeCredential(node, adminAccount);
    // Admin of the organization registers.
    principal = asPrincipal({ id: ORG_ADMIN_ID, tenantId: ORG_A }, adminAccount);
    const created = await server.inject({
      method: 'POST',
      url: '/api/v1/interactions/enterprise-devices',
      payload: { nodeId: node, label: 'route-device' }
    });
    expect(created.statusCode).toBe(201);
    expect(created.json().device.nodeId).toBe(node);

    // Same node twice: honest conflict.
    const duplicate = await server.inject({
      method: 'POST',
      url: '/api/v1/interactions/enterprise-devices',
      payload: { nodeId: node }
    });
    expect(duplicate.statusCode).toBe(409);
    expect(duplicate.json().error.code).toBe('duplicate_node');

    // A member of the same org is not an admin.
    principal = asPrincipal({ id: ORG_MEMBER_ID, tenantId: ORG_A }, memberAccount);
    const member = await server.inject({
      method: 'POST',
      url: '/api/v1/interactions/enterprise-devices',
      payload: { nodeId: newEntityId() }
    });
    expect(member.statusCode).toBe(403);
    expect(member.json().error.code).toBe('permission_denied');

    // A personal space cannot register enterprise devices at all.
    principal = asPrincipal({ id: PERSONAL_ID, tenantId: HOME }, memberAccount);
    const personal = await server.inject({
      method: 'POST',
      url: '/api/v1/interactions/enterprise-devices',
      payload: { nodeId: newEntityId() }
    });
    expect(personal.statusCode).toBe(403);
    expect(personal.json().error.code).toBe('tenant_not_eligible');

    // No authoritative account: the same 403 every interaction route gives.
    principal = null;
    const anonymous = await server.inject({
      method: 'GET',
      url: '/api/v1/interactions/enterprise-devices'
    });
    expect(anonymous.statusCode).toBe(403);
    expect(anonymous.json().error.code).toBe('account_resolution_required');

    // Member discovery lists the registered device; member revoke is 403.
    principal = asPrincipal({ id: ORG_MEMBER_ID, tenantId: ORG_A }, memberAccount);
    const discovery = await server.inject({
      method: 'GET',
      url: '/api/v1/interactions/enterprise-devices'
    });
    expect(
      (discovery.json().devices as Array<{ nodeId: string }>).some((row) => row.nodeId === node)
    ).toBe(true);
    const memberRevoke = await server.inject({
      method: 'DELETE',
      url: `/api/v1/interactions/enterprise-devices/${node}`
    });
    expect(memberRevoke.statusCode).toBe(403);

    // Admin revocation is immediate on the next discovery read; repeat 404.
    principal = asPrincipal({ id: ORG_ADMIN_ID, tenantId: ORG_A }, adminAccount);
    const revoked = await server.inject({
      method: 'DELETE',
      url: `/api/v1/interactions/enterprise-devices/${node}`
    });
    expect(revoked.statusCode).toBe(200);
    const gone = await server.inject({
      method: 'DELETE',
      url: `/api/v1/interactions/enterprise-devices/${node}`
    });
    expect(gone.statusCode).toBe(404);
    principal = asPrincipal({ id: ORG_MEMBER_ID, tenantId: ORG_A }, memberAccount);
    const afterRevoke = await server.inject({
      method: 'GET',
      url: '/api/v1/interactions/enterprise-devices'
    });
    expect(
      (afterRevoke.json().devices as Array<{ nodeId: string }>).some((row) => row.nodeId === node)
    ).toBe(false);
  });

  it('A23: leaving the organization drops the device from the next discovery; account and pairing rows untouched', async () => {
    const node = newEntityId();
    await seedNodeCredential(node, adminAccount);
    await store.register({
      tenantId: ORG_A,
      nodeId: node,
      label: 'leave-device',
      createdByAccountId: adminAccount
    });
    principal = asPrincipal({ id: ORG_MEMBER_ID, tenantId: ORG_A }, memberAccount);
    const before = await server.inject({
      method: 'GET',
      url: '/api/v1/interactions/enterprise-devices'
    });
    expect(
      (before.json().devices as Array<{ nodeId: string }>).some((row) => row.nodeId === node)
    ).toBe(true);

    // The participation service's leave() outcome for the org membership
    // (status 'left'): the LIVE query stops resolving.
    await pool.query(
      "UPDATE identity_account_memberships SET status='left', left_at=now() WHERE user_id=$1",
      [ORG_MEMBER_ID]
    );
    const after = await server.inject({
      method: 'GET',
      url: '/api/v1/interactions/enterprise-devices'
    });
    expect(
      (after.json().devices as Array<{ nodeId: string; tenantId: string }>).filter(
        (row) => row.tenantId === ORG_A
      )
    ).toEqual([]);

    // The account itself is untouched: id unchanged, personal membership
    // still linked, the OTHER enterprise's devices still listed.
    const accountNow = (
      await pool.query<{ account_id: string }>(
        'SELECT account_id FROM identity_account_memberships WHERE user_id=$1',
        [PERSONAL_ID]
      )
    ).rows[0]!.account_id;
    expect(accountNow).toBe(memberAccount);
    const personalLinked = await pool.query(
      "SELECT 1 FROM identity_account_memberships WHERE user_id=$1 AND status='linked'",
      [PERSONAL_ID]
    );
    expect(personalLinked.rowCount).toBe(1);
    const otherOrgNode = newEntityId();
    await seedNodeCredential(otherOrgNode, adminAccount);
    await store.register({
      tenantId: ORG_B,
      nodeId: otherOrgNode,
      createdByAccountId: adminAccount
    });
    const stillListed = await server.inject({
      method: 'GET',
      url: '/api/v1/interactions/enterprise-devices'
    });
    expect(
      (stillListed.json().devices as Array<{ nodeId: string }>).some(
        (row) => row.nodeId === otherOrgNode
      )
    ).toBe(true);
    await store.revoke({ tenantId: ORG_B, nodeId: otherOrgNode });
    await store.revoke({ tenantId: ORG_A, nodeId: node });
  });

  it('an SSO enterprise is not reachable from an account session (same line readResourceIdentity draws)', async () => {
    const node = newEntityId();
    await seedNodeCredential(node, adminAccount);
    await store.register({
      tenantId: ORG_B,
      nodeId: node,
      createdByAccountId: adminAccount
    });
    await pool.query('UPDATE identity_tenants SET sso_required=true WHERE id=$1', [ORG_B]);
    principal = asPrincipal({ id: ORG_B_MEMBER_ID, tenantId: ORG_B }, memberAccount);
    const contexts = await enterpriseContextsOfAccount(pool, memberAccount);
    expect(contexts.map((context) => context.tenantId)).toEqual([]);
    const discovery = await server.inject({
      method: 'GET',
      url: '/api/v1/interactions/enterprise-devices'
    });
    expect(
      (discovery.json().devices as Array<{ nodeId: string }>).some((row) => row.nodeId === node)
    ).toBe(false);
    await pool.query('UPDATE identity_tenants SET sso_required=false WHERE id=$1', [ORG_B]);
    await store.revoke({ tenantId: ORG_B, nodeId: node });
  });

  it('registration requires an active node credential paired to the calling admin account', async () => {
    const foreignNode = newEntityId();
    const unknownNode = newEntityId();
    const revokedNode = newEntityId();
    await seedNodeCredential(foreignNode, memberAccount);
    await seedNodeCredential(revokedNode, adminAccount, new Date());

    principal = asPrincipal({ id: ORG_ADMIN_ID, tenantId: ORG_A }, adminAccount);
    const foreignRes = await server.inject({
      method: 'POST',
      url: '/api/v1/interactions/enterprise-devices',
      payload: { nodeId: foreignNode, label: 'foreign-node' }
    });
    expect(foreignRes.statusCode).toBe(404);
    expect(foreignRes.json().error.code).toBe('node_not_found');

    const unknownRes = await server.inject({
      method: 'POST',
      url: '/api/v1/interactions/enterprise-devices',
      payload: { nodeId: unknownNode, label: 'unknown-node' }
    });
    expect(unknownRes.statusCode).toBe(404);
    expect(unknownRes.json().error.code).toBe('node_not_found');

    const revokedRes = await server.inject({
      method: 'POST',
      url: '/api/v1/interactions/enterprise-devices',
      payload: { nodeId: revokedNode, label: 'revoked-node' }
    });
    expect(revokedRes.statusCode).toBe(409);
    expect(revokedRes.json().error.code).toBe('node_revoked');
  });

  it('a node credential revoked after registration leaves member discovery and is flagged for the managing admin', async () => {
    const node = newEntityId();
    await seedNodeCredential(node, adminAccount);
    principal = asPrincipal({ id: ORG_ADMIN_ID, tenantId: ORG_A }, adminAccount);
    expect(
      (
        await server.inject({
          method: 'POST',
          url: '/api/v1/interactions/enterprise-devices',
          payload: { nodeId: node }
        })
      ).statusCode
    ).toBe(201);
    await pool.query(
      'UPDATE interaction_node_credentials SET revoked_at=now(), revocation_reason=$2 WHERE node_id=$1',
      [node, 'revoked-in-test']
    );

    principal = asPrincipal({ id: ORG_MEMBER_ID, tenantId: ORG_A }, memberAccount);
    const member = await server.inject({
      method: 'GET',
      url: '/api/v1/interactions/enterprise-devices'
    });
    expect(
      (member.json().devices as Array<{ nodeId: string }>).filter((row) => row.nodeId === node)
    ).toEqual([]);

    principal = asPrincipal({ id: ORG_ADMIN_ID, tenantId: ORG_A }, adminAccount);
    const admin = await server.inject({
      method: 'GET',
      url: '/api/v1/interactions/enterprise-devices'
    });
    expect(
      (
        admin.json().devices as Array<{
          nodeId: string;
          credentialActive: boolean;
        }>
      ).filter((row) => row.nodeId === node)
    ).toMatchObject([{ nodeId: node, credentialActive: false }]);
    expect(
      (
        await server.inject({
          method: 'DELETE',
          url: `/api/v1/interactions/enterprise-devices/${node}`
        })
      ).statusCode
    ).toBe(200);
  });
});
