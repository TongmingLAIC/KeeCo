import { SqlAdminDirectory } from '../apps/api/src/storage/admin-directory-store.js';
import { SqlOrganizationTeams } from '../apps/api/src/storage/organization-team-store.js';
import { SqlMonthlyQuotaAdmin } from '../apps/api/src/storage/monthly-quota-admin-store.js';
import {
  SqlCostGovernanceStore,
  webCostGovernanceHost
} from '../apps/api/src/storage/cost-governance-store.js';
import { randomBytes } from 'node:crypto';
import { existsSync } from 'node:fs';
import { resolve } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import Fastify, { type FastifyInstance } from 'fastify';
import type { Pool } from 'pg';
import { loadConfig } from '@keeco/config';
import { createPool, postgresEngine } from '@keeco/storage';
import { MonthlyBudgetService } from '@keeco/usage';
import { newEntityId } from '@keeco/ids';
import {
  AccountIdentityService,
  AccountParticipationService,
  LoginThrottle,
  IdentityAuthorizationService,
  RoleAdministrationError,
  type AuthorizationActor
} from '@keeco/identity';
import { registerAdminRoutes } from '../apps/api/src/admin-surfaces.js';
import {
  boundedTestDatabase,
  dropTestSchema,
  migrateTestSchema
} from './helpers/bounded-test-database.js';
import { openIdentityDirectory } from './helpers/identity-directory.js';

function pgMonthlyQuotaAdmin(pool: Pool) {
  const budget = new MonthlyBudgetService(pool);
  return new SqlMonthlyQuotaAdmin(
    budget.ledger,
    budget,
    new SqlCostGovernanceStore(
      postgresEngine(pool, { detached: true }),
      webCostGovernanceHost(pool, async () => new Map())
    )
  );
}

function pgAdminDirectory(pool: Pool) {
  const budget = new MonthlyBudgetService(pool);
  return new SqlAdminDirectory(budget.ledger, budget);
}

function pgOrganizationTeams(pool: Pool) {
  return new SqlOrganizationTeams(postgresEngine(pool), new MonthlyBudgetService(pool), {
    directorySync: true
  });
}

/**
 * D7 presentation cut (slice C): member/team/role administration concepts do
 * not exist in a personal space. The governance-write boundary answers
 * not_found/personal_space (the surface is absent — not 403), the users/teams
 * HTTP family answers 404 personal_space, and quota/billing/audit stay
 * reachable as personal self-views. The authorize() pipeline never branches
 * on kind (pinned by the untouched decision-path tests).
 */

const FIXED_NOW = new Date('2026-09-22T00:00:00Z');
const ORG = 'tenant-org';

async function makeStack(customRolesEnabled = true) {
  const identity = await openIdentityDirectory({ now: () => FIXED_NOW });
  cleanup.push(() => identity.close());
  const service = new IdentityAuthorizationService({
    users: identity.users,
    directory: identity.directory,
    transactor: identity.transactor,
    audit: identity.audit,
    customRolesEnabled,
    now: () => FIXED_NOW
  });
  return { identity, users: identity.users, service };
}

/** A personal tenant with its tenant_admin owner and an out-of-band second member row. */
async function makePersonalWorld(stack: Awaited<ReturnType<typeof makeStack>>) {
  const account = await stack.identity.seedUser({
    id: 'usr-owner',
    tenantId: 'tnt-personal-1',
    email: 'owner@personal.example',
    roles: ['tenant_admin']
  });
  await stack.identity.defineTenant('tnt-personal-1', { kind: 'personal' });
  // The governance surfaces must refuse to administer a second member row.
  await stack.identity.seedUser({
    id: 'usr-second',
    tenantId: 'tnt-personal-1',
    email: 'second@personal.example',
    roles: ['member']
  });
  return account;
}

const expectPersonalSpace = (error: unknown) => {
  expect(error).toBeInstanceOf(RoleAdministrationError);
  const adminError = error as RoleAdministrationError;
  expect(adminError.kind).toBe('not_found');
  expect(adminError.code).toBe('personal_space');
};

describe('personal-space governance cut (service layer)', () => {
  it('refuses custom-role definition and assignment in a personal space', async () => {
    const stack = await makeStack(true);
    const account = await makePersonalWorld(stack);
    const actor: AuthorizationActor = { userId: account.id, tenantId: account.tenantId };

    await stack.service
      .defineTenantRole({ actor, id: 'tr-1', name: 'X', permissionTemplate: 'member' })
      .then(() => {
        throw new Error('expected rejection');
      })
      .catch(expectPersonalSpace);
    await stack.service
      .assignTenantRole({ actor, userId: 'usr-second', roleId: 'tr-1', scope: 'tenant' })
      .then(() => {
        throw new Error('expected rejection');
      })
      .catch(expectPersonalSpace);
  });

  it('refuses role replacement in a personal space but keeps organization semantics', async () => {
    const stack = await makeStack(true);
    const account = await makePersonalWorld(stack);
    const actor: AuthorizationActor = { userId: account.id, tenantId: account.tenantId };

    await stack.service
      .replaceUserRoles({
        actor,
        tenantId: account.tenantId,
        userId: 'usr-second',
        roles: ['member']
      })
      .then(() => {
        throw new Error('expected rejection');
      })
      .catch(expectPersonalSpace);

    // Organization tenants are untouched: the same call succeeds there.
    await stack.identity.defineTenant(ORG, { status: 'active' });
    await stack.users.createUser({
      id: 'usr-org-admin',
      tenantId: ORG,
      email: 'admin@org.example',
      displayName: 'Org Admin',
      roles: ['tenant_admin'],
      passwordHash: 'test-hash'
    });
    await stack.users.createUser({
      id: 'usr-org-member',
      tenantId: ORG,
      email: 'member@org.example',
      displayName: 'Org Member',
      roles: ['member'],
      passwordHash: 'test-hash'
    });
    await stack.service.replaceUserRoles({
      actor: { userId: 'usr-org-admin', tenantId: ORG },
      tenantId: ORG,
      userId: 'usr-org-member',
      roles: ['member']
    });
    expect(await stack.identity.roleCodes('usr-org-member')).toEqual(['member']);
  });
});

// ---- HTTP surface (real PostgreSQL) ----

const cleanup: (() => Promise<unknown>)[] = [];
afterEach(async () => {
  for (const close of cleanup.splice(0).reverse()) await close();
});

const databaseConfig = resolve('.local/test-database.yaml');
const describePg = existsSync(databaseConfig) ? describe : describe.skip;

async function makeApp(pool: Pool, actor: { tenantId: string; userId: string }) {
  const app = Fastify({ logger: false });
  registerAdminRoutes(app, {
    directory: pgAdminDirectory(pool),
    teams: pgOrganizationTeams(pool),
    monthly: pgMonthlyQuotaAdmin(pool),
    authorize: async () => true,
    resolveActor: () => actor
  });
  cleanup.push(() => app.close());
  await app.ready();
  return app;
}

describePg('personal-space administration surfaces (PostgreSQL)', () => {
  async function makePool(): Promise<Pool> {
    const fileConfig = await loadConfig(databaseConfig);
    if (!fileConfig.database) throw new Error('Integration database is not configured');
    const schema = `personal_governance_${randomBytes(6).toString('hex')}`;
    const pool = createPool(boundedTestDatabase(fileConfig.database, schema), () => {});
    cleanup.push(async () => {
      try {
        await dropTestSchema(pool, schema);
      } finally {
        await pool.end();
      }
    });
    await migrateTestSchema(pool, schema);
    return pool;
  }

  it('answers 404 personal_space on users/teams and keeps quota reachable', async () => {
    const pool = await makePool();
    const accounts = new AccountIdentityService(pool, {
      sessionTtlMs: 600_000,
      rememberMeTtlMs: 600_000,
      throttle: new LoginThrottle({ maxAttempts: 5, lockoutMs: 60_000 })
    });
    cleanup.push(async () => {
      accounts.close();
      await accounts.drain();
    });
    const { login } = await accounts.register({
      email: 'personal-governance@example.test',
      password: 'Isolated-Governance-2026!',
      ip: null,
      userAgent: null
    });
    const personal = (
      await new AccountParticipationService(pool).list(login.principal.authentication)
    ).contexts.find((context) => context.kind === 'personal')!;
    const app: FastifyInstance = await makeApp(pool, {
      tenantId: personal.tenantId,
      userId: personal.id
    });

    for (const [method, url] of [
      ['GET', '/api/v1/users'],
      ['POST', '/api/v1/users'],
      ['POST', '/api/v1/users/delete'],
      ['POST', '/api/v1/users/suspend'],
      ['POST', '/api/v1/users/reset-password'],
      ['GET', '/api/v1/teams'],
      ['POST', '/api/v1/teams'],
      ['POST', '/api/v1/teams/update'],
      ['POST', '/api/v1/teams/members']
    ] as const) {
      const response = await app.inject({ method, url, payload: {} });
      expect(response.statusCode, `${method} ${url}`).toBe(404);
      expect(response.json().error.code, `${method} ${url}`).toBe('personal_space');
    }

    // The personal self-view remains available, but a read cannot create
    // an implicit funding policy. Provide an explicit isolated policy.
    const unavailable = await app.inject({ url: '/api/v1/quota' });
    expect(unavailable.statusCode).toBe(503);
    expect(unavailable.json().error.code).toBe('billing_policy_unavailable');
    expect(
      (await pool.query('SELECT * FROM tenant_quotas WHERE tenant_id=$1', [personal.tenantId])).rows
    ).toHaveLength(0);
    await pool.query(
      'INSERT INTO tenant_quotas(tenant_id,monthly_token_limit,monthly_cost_limit,member_monthly_token_limit,member_monthly_cost_limit) VALUES($1,0,0,0,0)',
      [personal.tenantId]
    );
    const quota = await app.inject({ url: '/api/v1/quota' });
    expect(quota.statusCode, quota.body).toBe(200);
  });

  it('organization tenants keep the full administration surface', async () => {
    const pool = await makePool();
    const orgTenant = newEntityId();
    await pool.query(`INSERT INTO identity_tenants (id, name) VALUES ($1, $1)`, [orgTenant]);
    const app = await makeApp(pool, { tenantId: orgTenant, userId: newEntityId() });

    const users = await app.inject({ url: '/api/v1/users' });
    expect(users.statusCode).toBe(200);
    const teams = await app.inject({ url: '/api/v1/teams' });
    expect(teams.statusCode).toBe(200);
  });
});
