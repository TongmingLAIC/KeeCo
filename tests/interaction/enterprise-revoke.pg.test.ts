import { randomBytes } from 'node:crypto';
import { existsSync } from 'node:fs';
import { resolve } from 'node:path';
import { dropTestSchema } from '../helpers/bounded-test-database.js';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import Fastify, { type FastifyInstance } from 'fastify';
import type { Pool } from 'pg';
import { newEntityId } from '@keeco/ids';
import { loadConfig } from '@keeco/config';
import { createPool, migrate, postgresEngine } from '@keeco/storage';
import { SqlIdentityStore, enterpriseContextsOfAccount, hashPassword } from '@keeco/identity';
import {
  LeaseManager,
  SqlEnterpriseAttachEndpointStore,
  SqlInteractionStore,
  ResourceManager
} from '@keeco/interaction-runtime';
import { CAPACITY_OCCUPYING_STATUSES } from '@keeco/browser-use';
import { DeterministicProvider } from './helpers/deterministic.js';
import type { SessionPrincipal } from '../../apps/api/src/session-auth.js';
import {
  createEnterpriseAttachResolver,
  registerInteractionEnterpriseAttachRoutes
} from '../../apps/api/src/interaction-enterprise.js';

/**
 * Enterprise resource revocation boundary — PG truth (2026-10-16 fix,
 * AGENTS.md 企业策略跟随具体资源及操作).
 *
 * The in-memory suite (enterprise-revoke.test.ts) proves the use-boundary
 * discipline hermetically. What ONLY the real database can prove here:
 *
 * - the resolver's `recheck` answers exact-entity liveness over the real
 *   identity/registry tables (revoked row, same-ref re-registration as a NEW
 *   entity, live membership drop);
 * - `listResourcesByAttachEndpoint` filters by the sealed JSONB
 *   `attachEndpointId` in the real interaction_resources rows;
 * - the DELETE route fires the composition's revocation sweep against real
 *   rows: tombstone (same-transaction fence bump), explicit lease revoke, and
 *   the honest `sweep` field in the response.
 *
 * All rows live in a throwaway schema (AGENTS.md 验收隔离纪律) — nothing
 * touches the shared keeco schema.
 */

const databaseConfig = resolve('.local/test-database.yaml');
const describePg = existsSync(databaseConfig) ? describe : describe.skip;

const hex = randomBytes(5).toString('hex');
const schema = `ent_revoke_${hex}`;
const ORG = `entrev-org-${hex}`;
const ADMIN_USER = `entrev-admin-${hex}`;
const MEMBER_USER = `entrev-member-${hex}`;
const HOME = `entrev-home-${hex}`;

describePg('enterprise resource revocation boundary (PG)', () => {
  let pool: Pool;
  let registry: SqlEnterpriseAttachEndpointStore;
  let store: SqlInteractionStore;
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
    const passwordHash = await hashPassword('ent-revoke-password-123');
    await identities.createUser({
      id: ADMIN_USER,
      tenantId: ORG,
      email: `${ADMIN_USER}@example.test`,
      displayName: 'Org Admin',
      roles: ['tenant_admin'],
      passwordHash
    });
    await identities.createUser({
      id: MEMBER_USER,
      tenantId: ORG,
      email: `${MEMBER_USER}@example.test`,
      displayName: 'Org Member',
      roles: [],
      passwordHash
    });
    await identities.createUser({
      id: `entrev-personal-${hex}`,
      tenantId: HOME,
      email: `entrev-personal-${hex}@example.test`,
      displayName: 'Personal Owner',
      roles: [],
      passwordHash
    });
    // The member's unified account: personal owner's account holds the org
    // membership (the account-directory re-pointing pattern).
    memberAccount = (
      await pool.query<{ account_id: string }>(
        'SELECT account_id FROM identity_account_memberships WHERE user_id=$1',
        [`entrev-personal-${hex}`]
      )
    ).rows[0]!.account_id;
    adminAccount = (
      await pool.query<{ account_id: string }>(
        'SELECT account_id FROM identity_account_memberships WHERE user_id=$1',
        [ADMIN_USER]
      )
    ).rows[0]!.account_id;
    await pool.query('UPDATE identity_account_memberships SET account_id=$1 WHERE user_id=$2', [
      memberAccount,
      MEMBER_USER
    ]);
    await pool.query("UPDATE identity_tenants SET kind='personal' WHERE id=$1", [HOME]);

    registry = new SqlEnterpriseAttachEndpointStore(postgresEngine(pool, { detached: true }));
    store = new SqlInteractionStore(postgresEngine(pool, { detached: true }));
    server = Fastify({ logger: false });
    server.decorateRequest('sessionPrincipal', null);
    server.addHook('onRequest', async (request) => {
      request.sessionPrincipal = principal;
    });
    registerInteractionEnterpriseAttachRoutes(server, {
      pool,
      store: registry,
      contextsOfAccount: (accountId) => enterpriseContextsOfAccount(pool, accountId),
      // The production sweep body (app.ts), verbatim in shape: tombstone every
      // live resource sealed to the revoked row + revoke its active lease.
      onEndpointRevoked: async ({ id, ref }) => {
        const sealed = await store.listResourcesByAttachEndpoint(id, CAPACITY_OCCUPYING_STATUSES);
        const leases = new LeaseManager({ store });
        for (const resource of sealed) {
          await store.writeTombstone({
            tombstoneId: newEntityId(),
            resourceId: resource.id,
            reason: `enterprise-endpoint-revoked:${ref}`,
            now: new Date()
          });
          const active = (await store.listActiveLeases()).find(
            (lease) => lease.resourceId === resource.id
          );
          if (active)
            await leases.revoke({
              leaseId: active.id,
              reason: `enterprise-endpoint-revoked:${ref}`
            });
        }
      }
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

  /** Provision an enterprise-sealed resource row (no browser involved). */
  async function provisionSealed(endpoint: {
    id: string;
    tenantId: string;
    ref: string;
    url: string;
  }) {
    const manager = new ResourceManager({ store, provider: new DeterministicProvider() });
    const provisioned = await manager.provision({
      scope: { tenantId: endpoint.tenantId, workspaceId: newEntityId() },
      ownerSubjectId: memberAccount,
      spec: {
        resourceId: newEntityId(),
        kind: 'browser',
        providerId: 'deterministic',
        providerVersion: '0.1.0',
        nodeId: newEntityId(),
        launchMode: 'attach',
        attachEndpointRef: endpoint.ref,
        attachEndpointUrl: endpoint.url,
        attachEndpointId: endpoint.id,
        attachTenantId: endpoint.tenantId
      },
      exclusivityKey: null
    });
    if (provisioned.status !== 'ready') throw new Error(`provision failed: ${provisioned.status}`);
    return provisioned.resource;
  }

  it('resolver recheck over real tables: exact entity, revocation, re-registration, membership', async () => {
    const resolver = createEnterpriseAttachResolver({
      contextsOfAccount: (accountId) => enterpriseContextsOfAccount(pool, accountId),
      store: registry
    });
    const registered = await registry.register({
      tenantId: ORG,
      ref: `recheck-${hex}`,
      url: 'http://127.0.0.1:9301',
      createdByAccountId: adminAccount
    });
    if (!registered.registered) throw new Error('register failed');
    const row = registered.record;

    expect(
      await resolver.recheck({ subjectId: memberAccount, endpointId: row.id, tenantId: ORG })
    ).toBe(true);

    // Same-ref re-registration only after revocation: old seal dead, new alive.
    await registry.revoke({ tenantId: ORG, id: row.id });
    expect(
      await resolver.recheck({ subjectId: memberAccount, endpointId: row.id, tenantId: ORG })
    ).toBe(false);
    const reRegistered = await registry.register({
      tenantId: ORG,
      ref: `recheck-${hex}`,
      url: 'http://127.0.0.1:9302',
      createdByAccountId: adminAccount
    });
    if (!reRegistered.registered) throw new Error('re-register failed');
    expect(reRegistered.record.id).not.toBe(row.id);
    expect(
      await resolver.recheck({ subjectId: memberAccount, endpointId: row.id, tenantId: ORG })
    ).toBe(false);
    expect(
      await resolver.recheck({
        subjectId: memberAccount,
        endpointId: reRegistered.record.id,
        tenantId: ORG
      })
    ).toBe(true);

    // Membership drop (the participation leave() outcome): new row still
    // active, but the account's live membership is gone → false.
    await pool.query(
      "UPDATE identity_account_memberships SET status='left', left_at=now() WHERE user_id=$1",
      [MEMBER_USER]
    );
    expect(
      await resolver.recheck({
        subjectId: memberAccount,
        endpointId: reRegistered.record.id,
        tenantId: ORG
      })
    ).toBe(false);
    await registry.revoke({ tenantId: ORG, id: reRegistered.record.id });
  });

  it('listResourcesByAttachEndpoint: JSONB seal match, status filter, exact entity only', async () => {
    const rowA = await registry.register({
      tenantId: ORG,
      ref: `sweep-a-${hex}`,
      url: 'http://127.0.0.1:9311',
      createdByAccountId: adminAccount
    });
    const rowB = await registry.register({
      tenantId: ORG,
      ref: `sweep-b-${hex}`,
      url: 'http://127.0.0.1:9312',
      createdByAccountId: adminAccount
    });
    if (!rowA.registered || !rowB.registered) throw new Error('register failed');

    const sealedA = await provisionSealed({ ...rowA.record });
    const sealedB = await provisionSealed({ ...rowB.record });
    const personal = await new ResourceManager({
      store,
      provider: new DeterministicProvider()
    }).provision({
      scope: { tenantId: HOME, workspaceId: newEntityId() },
      ownerSubjectId: memberAccount,
      spec: {
        resourceId: newEntityId(),
        kind: 'browser',
        providerId: 'deterministic',
        providerVersion: '0.1.0',
        nodeId: newEntityId(),
        launchMode: 'isolated'
      },
      exclusivityKey: null
    });
    if (personal.status !== 'ready') throw new Error('personal provision failed');

    // Exact-entity match: A's endpoint id finds ONLY sealedA; the unsealed
    // personal row never matches any enterprise endpoint.
    expect((await store.listResourcesByAttachEndpoint(rowA.record.id)).map((r) => r.id)).toEqual([
      sealedA.id
    ]);
    expect(
      (await store.listResourcesByAttachEndpoint(rowB.record.id, CAPACITY_OCCUPYING_STATUSES)).map(
        (r) => r.id
      )
    ).toEqual([sealedB.id]);

    // Closing B removes it from the occupying sweep set, not from history.
    const closed = await store.transitionResource(
      sealedB.id,
      (await store.getResource(sealedB.id))!.version,
      { status: 'closed', statusReason: 'test-close' },
      new Date()
    );
    if (!closed) throw new Error('close transition lost the CAS');
    expect(
      await store.listResourcesByAttachEndpoint(rowB.record.id, CAPACITY_OCCUPYING_STATUSES)
    ).toHaveLength(0);
    expect(await store.listResourcesByAttachEndpoint(rowB.record.id)).toHaveLength(1);

    await registry.revoke({ tenantId: ORG, id: rowA.record.id });
    await registry.revoke({ tenantId: ORG, id: rowB.record.id });
  });

  it('DELETE route: the sweep tombstones sealed resources, kills leases, bumps fences, reports done', async () => {
    const row = await registry.register({
      tenantId: ORG,
      ref: `route-${hex}`,
      url: 'http://127.0.0.1:9321',
      createdByAccountId: adminAccount
    });
    if (!row.registered) throw new Error('register failed');
    const sealed = await provisionSealed({ ...row.record });

    // An in-flight agent lease on the sealed resource — the exact thing the
    // sweep must kill.
    const leases = new LeaseManager({ store });
    const lease = await leases.acquire({
      resourceId: sealed.id,
      holder: { kind: 'run', runId: newEntityId() },
      ttlMs: 300_000
    });
    if ('refused' in lease) throw new Error(`lease refused: ${lease.refused}`);
    const fenceBefore = Number((await store.getResource(sealed.id))!.fence);

    principal = asPrincipal({ id: ADMIN_USER, tenantId: ORG }, adminAccount);
    const deleted = await server.inject({
      method: 'DELETE',
      url: `/api/v1/interactions/enterprise-attach-endpoints/${row.record.id}`
    });
    expect(deleted.statusCode).toBe(200);
    expect(deleted.json().sweep).toBe('done');

    // Fence rose — the tombstone bumps it in-transaction and the explicit
    // lease revoke (WP03: revoke raises fences) may bump it again. The
    // invalidation count only needs to be ≥1; stale tickets die by number.
    const after = await store.getResource(sealed.id);
    expect(Number(after!.fence)).toBeGreaterThan(fenceBefore);
    const killed = await store.getLease(lease.id);
    expect(killed?.status).toBe('revoked');
    // The tombstone row records WHY (the honest ledger).
    const stones = await store.listTombstones({ resourceId: sealed.id });
    expect(
      stones.some((stone) => stone.reason === `enterprise-endpoint-revoked:${row.record.ref}`)
    ).toBe(true);

    // A second DELETE is an honest 404 (already revoked — "not found" to the
    // admin face, so a repeated revoke cannot hide a typo).
    const again = await server.inject({
      method: 'DELETE',
      url: `/api/v1/interactions/enterprise-attach-endpoints/${row.record.id}`
    });
    expect(again.statusCode).toBe(404);
    principal = null;
  });
});
