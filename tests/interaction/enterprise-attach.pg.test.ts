import { randomBytes } from 'node:crypto';
import { existsSync } from 'node:fs';
import { resolve } from 'node:path';
import { dropTestSchema } from '../helpers/bounded-test-database.js';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import Fastify, { type FastifyInstance } from 'fastify';
import type { Pool } from 'pg';
import { loadConfig } from '@keeco/config';
import { createPool, migrate, postgresEngine } from '@keeco/storage';
import { SqlIdentityStore, enterpriseContextsOfAccount, hashPassword } from '@keeco/identity';
import { SqlEnterpriseAttachEndpointStore } from '@keeco/interaction-runtime';
import type { SessionPrincipal } from '../../apps/api/src/session-auth.js';
import {
  createEnterpriseAttachResolver,
  registerInteractionEnterpriseAttachRoutes
} from '../../apps/api/src/interaction-enterprise.js';

/**
 * WP12 step 1 PG truth — the enterprise attach overlay against the REAL
 * migrated identity tables and the 0266 DDL in a throwaway schema.
 *
 * A23 lives here in the exact production shape: the resolver's entitlement
 * is the account's LIVE memberships (linked + active user + active non-SSO
 * organization/team tenant), so a leave, an SSO flag or a revocation drops
 * the endpoint from the next resolution with no cache — while the account
 * row itself, its personal tenant and personal resources are untouched.
 * Route-level truths ride along: registration is a collective-tenant
 * tenant_admin act, discovery is member-scoped, revocation is immediate.
 */

const databaseConfig = resolve('.local/test-database.yaml');
const describePg = existsSync(databaseConfig) ? describe : describe.skip;

const hex = randomBytes(5).toString('hex');
const schema = `ent_attach_${hex}`;
const ORG_A = `ent-org-a-${hex}`;
const ORG_B = `ent-org-b-${hex}`;
const HOME = `ent-home-${hex}`;
const ORG_ADMIN_ID = `ent-admin-${hex}`;
const ORG_MEMBER_ID = `ent-member-${hex}`;
const ORG_B_MEMBER_ID = `ent-b-member-${hex}`;
const PERSONAL_ID = `ent-personal-${hex}`;

describePg('enterprise attach overlay (WP12 step 1, A23)', () => {
  let pool: Pool;
  let store: SqlEnterpriseAttachEndpointStore;
  let server: FastifyInstance;
  let memberAccount = '';
  let adminAccount = '';
  let principal: SessionPrincipal | null;

  const asPrincipal = (
    user: { id: string; tenantId: string } | null,
    accountId: string
  ): SessionPrincipal | null =>
    user ? ({ user, accountId } as unknown as SessionPrincipal) : null;

  beforeAll(async () => {
    const loaded = await loadConfig(databaseConfig);
    if (!loaded.database) throw new Error('Integration database is not configured');
    pool = createPool({ ...loaded.database, schema }, () => {});
    await migrate(pool, resolve('migrations'), schema);

    const identities = new SqlIdentityStore(postgresEngine(pool, { detached: true }));
    const passwordHash = await hashPassword('ent-attach-password-123');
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
    // The unified member: ONE account (the personal owner's) holding the
    // organization memberships — the account-directory re-pointing pattern.
    // Joining changed neither the account id nor the personal data.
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

    store = new SqlEnterpriseAttachEndpointStore(postgresEngine(pool, { detached: true }));
    const contextsOfAccount = (accountId: string) => enterpriseContextsOfAccount(pool, accountId);
    server = Fastify({ logger: false });
    server.decorateRequest('sessionPrincipal', null);
    server.addHook('onRequest', async (request) => {
      request.sessionPrincipal = principal;
    });
    registerInteractionEnterpriseAttachRoutes(server, {
      pool,
      store,
      contextsOfAccount
    });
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

  it('live enterprise contexts: organization memberships only, never the personal tenant', async () => {
    const contexts = await enterpriseContextsOfAccount(pool, memberAccount);
    expect(contexts.map((context) => context.tenantId).sort()).toEqual([ORG_A, ORG_B].sort());
    expect(contexts.every((context) => context.kind === 'organization')).toBe(true);
    // The admin's own account resolves its single org; a bogus account none.
    expect(await enterpriseContextsOfAccount(pool, adminAccount)).toHaveLength(1);
    expect(await enterpriseContextsOfAccount(pool, 'acct_none')).toEqual([]);
  });

  it('registry DDL: duplicate ACTIVE ref refuses; revocation keeps history; re-register is a fresh row', async () => {
    const first = await store.register({
      tenantId: ORG_A,
      ref: 'ddl-browser',
      url: 'http://127.0.0.1:9222',
      createdByAccountId: adminAccount
    });
    expect(first.registered).toBe(true);
    const duplicate = await store.register({
      tenantId: ORG_A,
      ref: 'ddl-browser',
      url: 'http://127.0.0.1:9999',
      createdByAccountId: adminAccount
    });
    expect(duplicate).toEqual({ registered: false, reason: 'duplicate_ref' });

    const record = first.registered ? first.record : null;
    expect(record).not.toBeNull();
    const revoked = await store.revoke({ tenantId: ORG_A, id: record!.id });
    expect(revoked?.revokedAt).not.toBeNull();
    expect(await store.listActive([ORG_A])).toHaveLength(0);

    const reRegistered = await store.register({
      tenantId: ORG_A,
      ref: 'ddl-browser',
      url: 'http://127.0.0.1:9333',
      createdByAccountId: adminAccount
    });
    expect(reRegistered.registered).toBe(true);
    const all = await store.list(ORG_A);
    expect(all.filter((endpoint) => endpoint.ref === 'ddl-browser')).toHaveLength(2);
    expect(all.filter((endpoint) => endpoint.revokedAt === null)).toHaveLength(1);
    await store.revoke({
      tenantId: ORG_A,
      id: reRegistered.registered ? reRegistered.record.id : ''
    });
  });

  it('resolver end-to-end over live membership: one match resolves, two is ambiguous, revoke heals it', async () => {
    const resolver = createEnterpriseAttachResolver({
      contextsOfAccount: (accountId) => enterpriseContextsOfAccount(pool, accountId),
      store
    });
    await store.register({
      tenantId: ORG_A,
      ref: 'shared-browser',
      url: 'http://127.0.0.1:9222',
      createdByAccountId: adminAccount
    });
    await store.register({
      tenantId: ORG_B,
      ref: 'shared-browser',
      url: 'http://127.0.0.1:9444',
      createdByAccountId: adminAccount
    });
    const ambiguous = await resolver.resolve({ subjectId: memberAccount, ref: 'shared-browser' });
    expect(ambiguous.ambiguous).toBe(true);
    expect(ambiguous.endpoint).toBeNull();

    const orgBActive = (await store.listActive([ORG_B])).find(
      (endpoint) => endpoint.ref === 'shared-browser'
    )!;
    await store.revoke({ tenantId: ORG_B, id: orgBActive.id });
    const resolved = await resolver.resolve({ subjectId: memberAccount, ref: 'shared-browser' });
    // The endpoint now carries its authoritative entity identity (the seal
    // every use-boundary recheck quotes) next to the connection URL.
    expect(resolved.ambiguous).toBe(false);
    expect(resolved.endpoint).toMatchObject({
      ref: 'shared-browser',
      url: 'http://127.0.0.1:9222'
    });
    expect(resolved.endpoint?.endpointId).toBeDefined();
    expect(resolved.endpoint?.tenantId).toBe(ORG_A);
    // An account with no enterprise membership never sees it.
    const outsider = await resolver.resolve({ subjectId: 'acct_outside', ref: 'shared-browser' });
    expect(outsider.endpoint).toBeNull();
  });

  // -- HTTP face ----------------------------------------------------------------

  it('registration is a collective-tenant tenant_admin act', async () => {
    // Admin of the organization registers.
    principal = asPrincipal({ id: ORG_ADMIN_ID, tenantId: ORG_A }, adminAccount);
    const created = await server.inject({
      method: 'POST',
      url: '/api/v1/interactions/enterprise-attach-endpoints',
      payload: { ref: 'route-browser', url: 'http://127.0.0.1:9222' }
    });
    expect(created.statusCode).toBe(201);
    const endpoint = created.json().endpoint as { id: string; ref: string };
    expect(endpoint.ref).toBe('route-browser');

    // Same ref twice: honest conflict.
    const duplicate = await server.inject({
      method: 'POST',
      url: '/api/v1/interactions/enterprise-attach-endpoints',
      payload: { ref: 'route-browser', url: 'http://127.0.0.1:9999' }
    });
    expect(duplicate.statusCode).toBe(409);

    // A member of the same org is not an admin.
    principal = asPrincipal({ id: ORG_MEMBER_ID, tenantId: ORG_A }, memberAccount);
    const member = await server.inject({
      method: 'POST',
      url: '/api/v1/interactions/enterprise-attach-endpoints',
      payload: { ref: 'member-browser', url: 'http://127.0.0.1:9223' }
    });
    expect(member.statusCode).toBe(403);
    expect(member.json().error.code).toBe('permission_denied');

    // A personal space cannot register enterprise endpoints at all.
    principal = asPrincipal({ id: PERSONAL_ID, tenantId: HOME }, memberAccount);
    const personal = await server.inject({
      method: 'POST',
      url: '/api/v1/interactions/enterprise-attach-endpoints',
      payload: { ref: 'personal-browser', url: 'http://127.0.0.1:9224' }
    });
    expect(personal.statusCode).toBe(403);
    expect(personal.json().error.code).toBe('tenant_not_eligible');

    // No authoritative account: the same 403 every interaction route gives.
    principal = null;
    const anonymous = await server.inject({
      method: 'GET',
      url: '/api/v1/interactions/enterprise-attach-endpoints'
    });
    expect(anonymous.statusCode).toBe(403);
    expect(anonymous.json().error.code).toBe('account_resolution_required');

    // Discovery lists what the MEMBER's live enterprises expose — with the
    // tenant named, so a same-ref collision is visible to the human.
    principal = asPrincipal({ id: ORG_MEMBER_ID, tenantId: ORG_A }, memberAccount);
    const discovery = await server.inject({
      method: 'GET',
      url: '/api/v1/interactions/enterprise-attach-endpoints'
    });
    expect(discovery.statusCode).toBe(200);
    const listed = discovery.json().endpoints as Array<{ ref: string; tenantId: string }>;
    expect(listed.some((row) => row.ref === 'route-browser' && row.tenantId === ORG_A)).toBe(true);

    // Revocation is admin-only and takes effect on the next discovery read.
    const memberRevoke = await server.inject({
      method: 'DELETE',
      url: `/api/v1/interactions/enterprise-attach-endpoints/${endpoint.id}`
    });
    expect(memberRevoke.statusCode).toBe(403);
    principal = asPrincipal({ id: ORG_ADMIN_ID, tenantId: ORG_A }, adminAccount);
    const revoked = await server.inject({
      method: 'DELETE',
      url: `/api/v1/interactions/enterprise-attach-endpoints/${endpoint.id}`
    });
    expect(revoked.statusCode).toBe(200);
    const gone = await server.inject({
      method: 'DELETE',
      url: `/api/v1/interactions/enterprise-attach-endpoints/${endpoint.id}`
    });
    expect(gone.statusCode).toBe(404);
    principal = asPrincipal({ id: ORG_MEMBER_ID, tenantId: ORG_A }, memberAccount);
    const afterRevoke = await server.inject({
      method: 'GET',
      url: '/api/v1/interactions/enterprise-attach-endpoints'
    });
    expect(
      (afterRevoke.json().endpoints as Array<{ id: string }>).some((row) => row.id === endpoint.id)
    ).toBe(false);
  });

  it('rejects registration for a different enterprise and revocation of its endpoint', async () => {
    const url = '/api/v1/interactions/enterprise-attach-endpoints';
    principal = asPrincipal({ id: ORG_ADMIN_ID, tenantId: ORG_A }, adminAccount);
    expect((await server.inject({ method: 'GET', url })).json().manageableTenantId).toBe(ORG_A);
    const body = { ref: 'foreign-test', url: 'ws://127.0.0.1:9222' };
    expect(
      (await server.inject({ method: 'POST', url, payload: { ...body, expectedTenantId: ORG_B } }))
        .statusCode
    ).toBe(403);
    const foreign = await store.register({
      ...body,
      tenantId: ORG_B,
      createdByAccountId: adminAccount
    });
    if (!foreign.registered) throw new Error('foreign registration missing');
    expect(
      (await server.inject({ method: 'DELETE', url: url + '/' + foreign.record.id })).statusCode
    ).toBe(404);
    expect((await store.listActive([ORG_B])).some((row) => row.id === foreign.record.id)).toBe(
      true
    );
    principal = asPrincipal({ id: ORG_MEMBER_ID, tenantId: ORG_A }, memberAccount);
    expect((await server.inject({ method: 'GET', url })).json().manageableTenantId).toBeNull();
  });

  it('A23: leaving the organization drops the enterprise endpoint from the next resolution', async () => {
    const resolver = createEnterpriseAttachResolver({
      contextsOfAccount: (accountId) => enterpriseContextsOfAccount(pool, accountId),
      store
    });
    await store.register({
      tenantId: ORG_A,
      ref: 'leave-browser',
      url: 'http://127.0.0.1:9225',
      createdByAccountId: adminAccount
    });
    const before = await resolver.resolve({ subjectId: memberAccount, ref: 'leave-browser' });
    expect(before.endpoint?.url).toBe('http://127.0.0.1:9225');

    // The participation service's leave() outcome for the org membership
    // (status 'left' + user suspended): the LIVE query stops resolving.
    await pool.query(
      "UPDATE identity_account_memberships SET status='left', left_at=now() WHERE user_id=$1",
      [ORG_MEMBER_ID]
    );
    const after = await resolver.resolve({ subjectId: memberAccount, ref: 'leave-browser' });
    expect(after.endpoint).toBeNull();
    expect(after.ambiguous).toBe(false);

    // The account itself is untouched: id unchanged, personal membership
    // still linked, the OTHER enterprise still resolves its own endpoint.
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
    const otherOrg = await store.register({
      tenantId: ORG_B,
      ref: 'org-b-browser',
      url: 'http://127.0.0.1:9226',
      createdByAccountId: adminAccount
    });
    expect(otherOrg.registered).toBe(true);
    const stillResolves = await resolver.resolve({
      subjectId: memberAccount,
      ref: 'org-b-browser'
    });
    expect(stillResolves.endpoint?.url).toBe('http://127.0.0.1:9226');
  });

  it('an SSO enterprise is not reachable from an account session (same line readResourceIdentity draws)', async () => {
    await pool.query('UPDATE identity_tenants SET sso_required=true WHERE id=$1', [ORG_B]);
    const contexts = await enterpriseContextsOfAccount(pool, memberAccount);
    expect(contexts.map((context) => context.tenantId)).toEqual([]);
    await pool.query('UPDATE identity_tenants SET sso_required=false WHERE id=$1', [ORG_B]);
  });
});
