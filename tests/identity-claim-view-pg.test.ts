import { dropTestSchema } from './helpers/bounded-test-database.js';
import { randomBytes } from 'node:crypto';
import { existsSync } from 'node:fs';
import { resolve } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import Fastify, { type FastifyRequest } from 'fastify';
import type { ConnectionsService } from '@keeco/connections';
import type { IdentityClaimState } from '@keeco/contracts';
import { loadConfig } from '@keeco/config';
import { newEntityId } from '@keeco/ids';
import { createPool, migrate, postgresEngine } from '@keeco/storage';
import { AccountClaimStateError, AccountClaimStore, type AccountClaimPlan } from '@keeco/session';
import {
  IDENTITY_ERRORS,
  AccountMergeStore,
  type AccountIdentityService,
  type AccountParticipationService,
  type IdentityService
} from '@keeco/identity';
import { createIdentityClaimView } from '../apps/api/src/identity-claim-view.js';
import {
  createSessionGuard,
  type SessionGuard,
  type SessionPrincipal
} from '../apps/api/src/session-auth.js';
import { registerConnectionTransportRoutes } from '../apps/api/src/connection-transport.js';

type Pool = ReturnType<typeof createPool>;

/**
 * Cloud §9.7 IdentityClaimState collector (matrix R48, owner A02; ruling
 * `a01-ruling-a02-g4-g5.md` §一.4 + §二.5). Three surfaces, one authority:
 *
 * - the FACTORY `createIdentityClaimView` (A01's single implementation over
 *   A03's pure projection) decides the state. This suite drives it against
 *   REAL PG facts — `identity_account_id_history` for the terminal answer,
 *   `AccountClaimStore`'s durable unfinished plan for `claiming` — never a
 *   test-local re-projection;
 * - the transport serves the frozen `identityClaimStateSchema` and maps the
 *   typed `AccountClaimStateError` to 503, never a guessed view;
 * - the session door in front of the route is `createSessionGuard.require`
 *   (the same call app.ts makes at its onRequest hook): an unauthenticated
 *   read is 401 and never reaches the factory.
 *
 * Read-only by contract: every read face below is invoked around row counts
 * (merge ledger, claim plans/receipts, audit) that must not move.
 *
 * PG-backed, sources only — never executed during development; runs in A05's
 * isolated verification against a throwaway schema. Skips silently without
 * `.local/test-database.yaml`.
 */
const configPath = resolve('.local/test-database.yaml');
const describePg = existsSync(configPath) ? describe : describe.skip;
const cleanup: (() => Promise<unknown>)[] = [];
afterEach(async () => {
  for (const close of cleanup.splice(0).reverse()) await close();
});

const TENANT = 'tenant-claim-view';
const COOKIE = 'keeco_session';
const PATH = '/api/v1/connections/identity-claim';

/** The pairing half of the transport is irrelevant here but required by the
 * options type; no pairing route is invoked, so the stub never runs a step. */
const connectionsStub = {
  managementPort: () => ({})
} as unknown as ConnectionsService;

async function worldSchema(): Promise<{ pool: Pool }> {
  const config = await loadConfig(configPath);
  if (!config.database) throw new Error('Missing test database');
  const schema = `identity_claim_view_${randomBytes(8).toString('hex')}`;
  const pool = createPool({ ...config.database, schema }, () => {});
  cleanup.push(async () => {
    try {
      await dropTestSchema(pool, schema);
    } finally {
      await pool.end();
    }
  });
  await migrate(pool, resolve('migrations'), schema);
  return { pool };
}

async function seedAccount(pool: Pool, status: 'active' | 'merged' = 'active'): Promise<string> {
  const id = newEntityId();
  await pool.query(
    `INSERT INTO identity_accounts(id,status,authentication_mode,created_at)
     VALUES ($1,$2,'account',$3)`,
    [id, status, new Date()]
  );
  return id;
}

/** A terminal fact as the collector reads it: the old id maps forward to an
 * active survivor. The WRITE path that produces these rows is R46/R47's
 * subject; this read face only ever selects them. */
async function seedTerminalMerge(pool: Pool, source: string, target: string): Promise<void> {
  const planId = newEntityId();
  const at = new Date();
  await pool.query(
    `INSERT INTO identity_account_merge_plans
       (id,source_account_id,target_account_id,status,proposed_at,confirmed_at,completed_at)
     VALUES ($1,$2,$3,'completed',$4,$4,$4)`,
    [planId, source, target, at]
  );
  await pool.query(
    `INSERT INTO identity_account_id_history(old_account_id,new_account_id,plan_id,merged_at)
     VALUES ($1,$2,$3,$4)`,
    [source, target, planId, at]
  );
}

/** One durable unfinished claim plan, written through the REAL store. */
async function seedClaimPlan(pool: Pool, accountId: string): Promise<void> {
  const store = new AccountClaimStore(postgresEngine(pool, { detached: true }));
  const plan: AccountClaimPlan = {
    planId: newEntityId(),
    tenantId: TENANT,
    from: { principal: { type: 'user', id: accountId }, accountId },
    to: { principal: { type: 'user', id: newEntityId() }, accountId: newEntityId() },
    createdAt: new Date().toISOString(),
    steps: [
      {
        stepId: 'drop-checkpoint:view-cp-1',
        action: 'drop-checkpoint',
        ref: 'view-cp-1',
        resourceKind: 'session',
        resourceId: 'view-session-1',
        detail: 'view fixture'
      }
    ],
    digest: 'sha256:view-fixture'
  };
  expect(await store.create(plan)).toBe('created');
}

async function rowCounts(pool: Pool): Promise<Record<string, number>> {
  const tables = [
    'identity_account_merge_plans',
    'identity_account_merge_receipts',
    'identity_account_id_history',
    'account_claim_plans',
    'account_claim_receipts',
    'identity_audit_log'
  ];
  const counts: Record<string, number> = {};
  for (const table of tables) {
    const row = (await pool.query(`SELECT count(*)::int AS n FROM ${table}`)).rows[0];
    counts[table] = Number(row?.['n'] ?? -1);
  }
  return counts;
}

const actorOf =
  (accountId: string | undefined) => async (): Promise<{ tenantId: string; accountId?: string }> =>
    accountId === undefined ? { tenantId: TENANT } : { tenantId: TENANT, accountId };

/** Real merge + claim stores over the throwaway schema. */
function stores(pool: Pool): {
  accountMerge: AccountMergeStore;
  claims: AccountClaimStore;
} {
  return {
    accountMerge: new AccountMergeStore(postgresEngine(pool, { detached: true }), async () => null),
    claims: new AccountClaimStore(postgresEngine(pool, { detached: true }))
  };
}

/** Composition mirror of app.ts: the subject is the route's OWN authenticated
 * session principal, never a host-wide default. */
function routeView(deps: { accountMerge: AccountMergeStore; claims: AccountClaimStore }) {
  return (request: FastifyRequest): Promise<IdentityClaimState> => {
    const principal = request.sessionPrincipal;
    const factory = createIdentityClaimView({
      actor: async () => {
        if (!principal) return null;
        const accountId = principal.accountAuthentication?.accountId;
        return {
          tenantId: principal.user.tenantId,
          ...(accountId === undefined ? {} : { accountId })
        };
      },
      accountMerge: deps.accountMerge,
      claims: deps.claims
    });
    return factory();
  };
}

describePg('data: cloud identity-claim view (R48 collector over PG facts)', () => {
  it('renders exactly the three steady states and never writes a row', async () => {
    const { pool } = await worldSchema();
    const survivor = await seedAccount(pool);
    const retired = await seedAccount(pool, 'merged');
    await seedTerminalMerge(pool, retired, survivor);
    const claiming = await seedAccount(pool);
    await seedClaimPlan(pool, claiming);
    const idle = await seedAccount(pool);
    const { accountMerge, claims } = stores(pool);
    const before = await rowCounts(pool);

    // Terminal fact: the local default still names the retired id and the
    // merge ledger resolves it forward to a DIFFERENT survivor.
    expect(
      await createIdentityClaimView({ actor: actorOf(retired), accountMerge, claims })()
    ).toEqual({ state: 'claimed', localDefaultId: retired, claimable: false, blockers: [] });
    // Durable unfinished plan involving this account ⇒ in flight, not claimable.
    expect(
      await createIdentityClaimView({ actor: actorOf(claiming), accountMerge, claims })()
    ).toEqual({ state: 'claiming', localDefaultId: claiming, claimable: false, blockers: [] });
    // No terminal fact, no plan ⇒ the honest neutral claimable render.
    expect(await createIdentityClaimView({ actor: actorOf(idle), accountMerge, claims })()).toEqual(
      {
        state: 'unclaimed',
        localDefaultId: idle,
        claimable: true,
        blockers: []
      }
    );

    expect(await rowCounts(pool)).toEqual(before);
  });

  it('answers a terminal claim without consulting the optional in-flight face', async () => {
    const { pool } = await worldSchema();
    const survivor = await seedAccount(pool);
    const retired = await seedAccount(pool, 'merged');
    await seedTerminalMerge(pool, retired, survivor);
    const before = await rowCounts(pool);
    const claims = {
      claimInFlight: async (): Promise<boolean> => {
        throw new Error('a terminal state must never be downgraded by claimInFlight');
      }
    };
    const view = createIdentityClaimView({
      actor: actorOf(retired),
      accountMerge: new AccountMergeStore(
        postgresEngine(pool, { detached: true }),
        async () => null
      ),
      claims
    });
    expect(await view()).toEqual({
      state: 'claimed',
      localDefaultId: retired,
      claimable: false,
      blockers: []
    });
    expect(await rowCounts(pool)).toEqual(before);
  });

  it('refuses with the typed 503 whenever a fact is not honestly derivable', async () => {
    const { pool } = await worldSchema();
    const account = await seedAccount(pool);
    const { accountMerge, claims } = stores(pool);
    const typed = async (view: () => Promise<IdentityClaimState>): Promise<string> => {
      try {
        await view();
      } catch (error) {
        expect(error).toBeInstanceOf(AccountClaimStateError);
        return (error as AccountClaimStateError).code;
      }
      throw new Error('the view was expected to refuse');
    };
    // No session principal at all (the door answers 401 before this; the
    // factory must still fail closed if it is ever called without one).
    expect(
      await typed(createIdentityClaimView({ actor: async () => null, accountMerge, claims }))
    ).toBe('account_claim_state_unavailable');
    // A session without an account: no local default subject yet.
    expect(
      await typed(createIdentityClaimView({ actor: actorOf(undefined), accountMerge, claims }))
    ).toBe('account_claim_state_unavailable');
    // An older store satisfies the port without the in-flight read face.
    expect(
      await typed(createIdentityClaimView({ actor: actorOf(account), accountMerge, claims: {} }))
    ).toBe('account_claim_state_unavailable');
    // A failing in-flight read is never guessed around as "idle".
    expect(
      await typed(
        createIdentityClaimView({
          actor: actorOf(account),
          accountMerge,
          claims: {
            claimInFlight: async () => {
              throw new Error('claim store unavailable');
            }
          }
        })
      )
    ).toBe('account_claim_state_unavailable');
  });

  it('serves the frozen DTO behind the session door (401, then 200)', async () => {
    const { pool } = await worldSchema();
    const accountId = await seedAccount(pool);
    const { accountMerge, claims } = stores(pool);
    const session = sessionFixture(accountId);
    const app = Fastify();
    cleanup.push(() => app.close());
    let viewCalls = 0;
    app.addHook('onRequest', async (request, reply) => {
      if (request.url.split('?')[0] !== PATH) return;
      const principal = await session.guard.require(request, reply);
      if (principal) request.sessionPrincipal = principal;
    });
    registerConnectionTransportRoutes(app, {
      connections: connectionsStub,
      identityClaim: {
        view: (request) => {
          viewCalls += 1;
          return routeView({ accountMerge, claims })(request);
        }
      },
      readToken: () => null
    });
    await app.ready();

    const anonymous = await app.inject({ method: 'GET', url: PATH });
    expect(anonymous.statusCode).toBe(401);
    expect((anonymous.json() as { error?: { code?: string } }).error?.code).toBe(
      IDENTITY_ERRORS.invalidCredentials
    );
    expect(viewCalls).toBe(0);

    const served = await app.inject({
      method: 'GET',
      url: PATH,
      headers: { cookie: `${COOKIE}=${session.token}` }
    });
    expect(served.statusCode).toBe(200);
    expect(served.json()).toEqual({
      state: 'unclaimed',
      localDefaultId: accountId,
      claimable: true,
      blockers: []
    });
    expect(viewCalls).toBe(1);
  });

  it('maps the typed 503 and a drifted projection through the route envelope', async () => {
    const { pool } = await worldSchema();
    await seedAccount(pool);
    const { accountMerge, claims } = stores(pool);
    // A genuinely account-less session: the door fills the principal, the
    // factory refuses with the typed 503 (the cloud "no default subject" case).
    const noAccount = noAccountSessionFixture();
    const app = Fastify();
    cleanup.push(() => app.close());
    app.addHook('onRequest', async (request) => {
      if (request.url.split('?')[0] !== PATH) return;
      request.sessionPrincipal = noAccount;
    });
    registerConnectionTransportRoutes(app, {
      connections: connectionsStub,
      identityClaim: { view: routeView({ accountMerge, claims }) },
      readToken: () => null
    });
    await app.ready();
    const unavailable = await app.inject({ method: 'GET', url: PATH });
    expect(unavailable.statusCode).toBe(503);
    expect((unavailable.json() as { error?: { code?: string } }).error?.code).toBe(
      'account_claim_state_unavailable'
    );

    // A projection that drifts from the frozen DTO is a 500, never a body.
    const drifted = Fastify();
    cleanup.push(() => drifted.close());
    registerConnectionTransportRoutes(drifted, {
      connections: connectionsStub,
      identityClaim: {
        view: async () => ({ state: 'bogus' }) as unknown as IdentityClaimState
      },
      readToken: () => null
    });
    await drifted.ready();
    const drift = await drifted.inject({ method: 'GET', url: PATH });
    expect(drift.statusCode).toBe(500);
    expect((drift.json() as { error?: { code?: string } }).error?.code).toBe('INTERNAL_ERROR');
  });
});

/** Real `createSessionGuard.require` with stubbed identity facts: the 401
 * envelope and principal assembly under test here are the guard's, and its
 * resolution internals are covered by the guard's own suites. */
function sessionFixture(accountId: string): { guard: SessionGuard; token: string } {
  const token = `acs_${randomBytes(32).toString('base64url')}`;
  const userId = newEntityId();
  const sessionId = newEntityId();
  const authentication = { kind: 'account-session' as const, accountId, sessionId };
  const createdAt = new Date().toISOString();
  const user = {
    id: userId,
    tenantId: TENANT,
    email: 'claim-view@pg.test',
    displayName: 'claim view',
    status: 'active' as const,
    roles: [],
    passwordHash: 'unusable:view',
    passwordChangeRequired: false,
    createdAt,
    updatedAt: createdAt
  };
  const guard = createSessionGuard({
    identity: { userById: async () => user } as unknown as IdentityService,
    cookieName: COOKIE,
    participation: {
      resolve: async () => ({ userId, tenantId: TENANT, accountId })
    } as unknown as AccountParticipationService,
    accounts: {
      resolve: async (presented: string) =>
        presented === token
          ? {
              authentication,
              email: user.email,
              displayName: user.displayName,
              session: {
                id: sessionId,
                createdAt,
                expiresAt: new Date(Date.now() + 3_600_000).toISOString(),
                rememberMe: false,
                ip: null,
                userAgent: null
              }
            }
          : null,
      ensureOwnerContext: async () => 'claim-view-owner-context'
    } as unknown as AccountIdentityService
  });
  return { guard, token };
}

/** A genuinely account-less session shape (the cloud "no local default
 * subject" case): the door fills the principal, the factory refuses. */
function noAccountSessionFixture(): SessionPrincipal {
  const userId = newEntityId();
  const createdAt = new Date().toISOString();
  return {
    user: {
      id: userId,
      tenantId: TENANT,
      email: 'claim-view@pg.test',
      displayName: 'claim view',
      status: 'active',
      roles: [],
      passwordHash: 'unusable:view',
      passwordChangeRequired: false,
      createdAt,
      updatedAt: createdAt
    },
    session: {
      id: newEntityId(),
      userId,
      tenantId: TENANT,
      tokenHash: '0'.repeat(64),
      rememberMe: false,
      createdAt,
      expiresAt: new Date(Date.now() + 3_600_000).toISOString(),
      revokedAt: null,
      ip: null,
      userAgent: null
    }
  };
}
