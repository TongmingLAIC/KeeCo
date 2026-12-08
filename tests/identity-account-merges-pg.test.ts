import { dropTestSchema } from './helpers/bounded-test-database.js';
import { randomBytes } from 'node:crypto';
import { existsSync } from 'node:fs';
import { resolve } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import Fastify, { type FastifyInstance } from 'fastify';
import type { ConnectionsService } from '@keeco/connections';
import { loadConfig } from '@keeco/config';
import { newEntityId } from '@keeco/ids';
import { createPool, migrate, postgresEngine } from '@keeco/storage';
import {
  SqlAccountIdentityStore,
  AccountMergeStore,
  hashSessionToken,
  type AccountMergeTokenResolver,
  type AccountPrincipal
} from '@keeco/identity';
import { registerConnectionTransportRoutes } from '../apps/api/src/connection-transport.js';

type Pool = ReturnType<typeof createPool>;

/**
 * Cloud account-merge HTTP surface (matrix R47, owner A02; ruling
 * `a01-ruling-a02-g4-g5.md` §二.5). The route file `connection-transport.ts`
 * decides nothing: it validates the frozen contracts DTOs and maps
 * `AccountMergeError` to its status + envelope. This suite asserts exactly
 * that mapping over the REAL PG twin — the plan state machine, the receipt
 * list and the resolution envelope must be the port's, not the route's.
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

interface World {
  pool: Pool;
  app: FastifyInstance;
  seed: (deviceKey: string) => Promise<{ accountId: string; token: string }>;
  plans: () => Promise<number>;
}

/** The pairing half of the transport is irrelevant here but required by the
 * options type; no pairing route is invoked, so the stub never runs a step. */
const connectionsStub = {
  managementPort: () => ({})
} as unknown as ConnectionsService;

async function world(): Promise<World> {
  const { pool } = await worldSchema();
  const accounts = new SqlAccountIdentityStore(postgresEngine(pool, { detached: true }), {
    sessionTtlMs: 10 * 60_000,
    rememberMeTtlMs: 60 * 60_000
  });
  const resolver: AccountMergeTokenResolver = async (token) => {
    const principal: AccountPrincipal | null = await accounts.resolve(token);
    return principal ? { accountId: principal.authentication.accountId } : null;
  };
  const merges = new AccountMergeStore(postgresEngine(pool, { detached: true }), resolver);
  const app = Fastify();
  cleanup.push(() => app.close());
  registerConnectionTransportRoutes(app, {
    connections: connectionsStub,
    accountMerge: merges,
    readToken: () => null
  });
  await app.ready();
  return {
    pool,
    app,
    seed: (deviceKey: string) => seedAccount(pool, deviceKey),
    plans: async () =>
      Number(
        (await pool.query('SELECT count(*)::int AS n FROM identity_account_merge_plans')).rows[0]?.[
          'n'
        ]
      )
  };
}

// Kept separate so the Fastify World above stays readable.
async function worldSchema(): Promise<{ pool: Pool }> {
  const config = await loadConfig(configPath);
  if (!config.database) throw new Error('Missing test database');
  const schema = `identity_account_merges_${randomBytes(8).toString('hex')}`;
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

async function seedAccount(
  pool: Pool,
  deviceKey: string
): Promise<{ accountId: string; token: string }> {
  const accountId = newEntityId();
  const deviceId = newEntityId();
  const token = `acs_${randomBytes(32).toString('base64url')}`;
  const now = new Date();
  await pool.query(
    `INSERT INTO identity_accounts(id,status,authentication_mode,created_at)
     VALUES ($1,'active','account',$2)`,
    [accountId, now]
  );
  await pool.query(
    `INSERT INTO identity_account_credentials
       (account_id,email,display_name,password_hash,version,created_at,updated_at)
     VALUES ($1,$2,'side','unusable:side',1,$3,$3)`,
    [accountId, `side.${accountId}@merges.pg.test`, now]
  );
  await pool.query(
    `INSERT INTO identity_login_devices
       (id,account_id,key_hash,user_agent,first_login_at,last_login_at,last_seen_at,is_primary)
     VALUES ($1,$2,$3,'seeded',$4,$4,$4,true)`,
    [deviceId, accountId, hashSessionToken(deviceKey), now]
  );
  await pool.query(
    `INSERT INTO identity_account_sessions
       (id,account_id,credential_version,token_hash,remember_me,expires_at,ip,user_agent,device_id,authenticated_by,created_at)
     VALUES ($1,$2,1,$3,false,$4,NULL,'seeded',$5,'legacy',$6)`,
    [
      newEntityId(),
      accountId,
      hashSessionToken(token),
      new Date(Date.now() + 60 * 60_000),
      deviceId,
      now
    ]
  );
  return { accountId, token };
}

const body = (response: { json: () => unknown }): Record<string, unknown> =>
  response.json() as Record<string, unknown>;
const errorCode = (response: { json: () => unknown }): string =>
  (body(response)['error'] as { code?: string } | undefined)?.code ?? '';

describePg('data: account-merges HTTP surface (PG twin)', () => {
  it('drives propose → read → confirm → execute → resolve through the frozen DTOs', async () => {
    const w = await world();
    const target = await w.seed('route-target');
    const source = await w.seed('route-source');
    const proposed = await w.app.inject({
      method: 'POST',
      url: '/api/v1/account-merges',
      payload: {
        sourceProof: { token: source.token },
        targetProof: { token: target.token },
        note: 'route-lifecycle'
      }
    });
    expect(proposed.statusCode).toBe(200);
    const plan = body(proposed);
    expect(plan['status']).toBe('proposed');
    expect(plan['sourceAccountId']).toBe(source.accountId);
    expect(plan['targetAccountId']).toBe(target.accountId);
    expect(plan['note']).toBe('route-lifecycle');
    expect(plan['receipts']).toEqual([]);
    const planId = String(plan['planId']);

    const read = await w.app.inject({ method: 'GET', url: `/api/v1/account-merges/${planId}` });
    expect(read.statusCode).toBe(200);
    expect(body(read)['planId']).toBe(planId);

    const confirmed = await w.app.inject({
      method: 'POST',
      url: `/api/v1/account-merges/${planId}/confirm`,
      payload: {
        sourceProof: { token: source.token },
        targetProof: { token: target.token }
      }
    });
    expect(confirmed.statusCode).toBe(200);
    expect(body(confirmed)['status']).toBe('confirmed');

    const executed = await w.app.inject({
      method: 'POST',
      url: `/api/v1/account-merges/${planId}/execute`
    });
    expect(executed.statusCode).toBe(200);
    const done = body(executed);
    expect(done['status']).toBe('completed');
    expect(done['executed']).toEqual(['history', 'retire-source', 'audit']);
    expect((done['receipts'] as unknown[]).length).toBe(3);

    const resolved = await w.app.inject({
      method: 'GET',
      url: `/api/v1/account-merges/resolve/${source.accountId}`
    });
    expect(resolved.statusCode).toBe(200);
    const resolution = body(resolved)['resolution'] as Record<string, unknown>;
    expect(resolution['accountId']).toBe(target.accountId);
    // No merge on record is `null`, indistinguishable from an unknown id.
    const unknown = await w.app.inject({
      method: 'GET',
      url: `/api/v1/account-merges/resolve/${newEntityId()}`
    });
    expect(unknown.statusCode).toBe(200);
    expect(body(unknown)['resolution']).toBeNull();
  });

  it('maps every typed merge refusal to its frozen status and code', async () => {
    const w = await world();
    const target = await w.seed('route-target');
    const source = await w.seed('route-source');
    const other = await w.seed('route-other');

    // Same-account propose.
    const same = await w.app.inject({
      method: 'POST',
      url: '/api/v1/account-merges',
      payload: { sourceProof: { token: target.token }, targetProof: { token: target.token } }
    });
    expect(same.statusCode).toBe(400);
    expect(errorCode(same)).toBe('MERGE_SAME_ACCOUNT');

    const proposed = await w.app.inject({
      method: 'POST',
      url: '/api/v1/account-merges',
      payload: { sourceProof: { token: source.token }, targetProof: { token: target.token } }
    });
    const planId = String(body(proposed)['planId']);

    // An unconfirmed plan cannot execute (state first, before any step).
    const premature = await w.app.inject({
      method: 'POST',
      url: `/api/v1/account-merges/${planId}/execute`
    });
    expect(premature.statusCode).toBe(409);
    expect(errorCode(premature)).toBe('MERGE_INVALID_STATE');

    // A dead token is not a proof: 401 with the port's own code.
    const stale = await w.app.inject({
      method: 'POST',
      url: `/api/v1/account-merges/${planId}/confirm`,
      payload: {
        sourceProof: { token: 'acs_dead_token' },
        targetProof: { token: target.token }
      }
    });
    expect(stale.statusCode).toBe(401);
    expect(errorCode(stale)).toBe('MERGE_PROOF_REQUIRED');

    // Swapped sides are a mismatch, not an implicit direction change.
    const swapped = await w.app.inject({
      method: 'POST',
      url: `/api/v1/account-merges/${planId}/confirm`,
      payload: {
        sourceProof: { token: target.token },
        targetProof: { token: other.token }
      }
    });
    expect(swapped.statusCode).toBe(400);
    expect(errorCode(swapped)).toBe('MERGE_PROOF_MISMATCH');

    // Confirmed plans may still be cancelled; execution then refuses.
    const confirmed = await w.app.inject({
      method: 'POST',
      url: `/api/v1/account-merges/${planId}/confirm`,
      payload: { sourceProof: { token: source.token }, targetProof: { token: target.token } }
    });
    expect(confirmed.statusCode).toBe(200);
    const cancelled = await w.app.inject({
      method: 'POST',
      url: `/api/v1/account-merges/${planId}/cancel`,
      payload: { proof: { token: source.token } }
    });
    expect(cancelled.statusCode).toBe(200);
    expect(body(cancelled)['status']).toBe('cancelled');
    const afterCancel = await w.app.inject({
      method: 'POST',
      url: `/api/v1/account-merges/${planId}/execute`
    });
    expect(afterCancel.statusCode).toBe(409);
    expect(errorCode(afterCancel)).toBe('MERGE_INVALID_STATE');

    // Unknown plans are typed 404s on every route that reads one.
    const missingId = newEntityId();
    expect(
      (await w.app.inject({ method: 'GET', url: `/api/v1/account-merges/${missingId}` })).statusCode
    ).toBe(404);
    const missingConfirm = await w.app.inject({
      method: 'POST',
      url: `/api/v1/account-merges/${missingId}/confirm`,
      payload: { sourceProof: { token: source.token }, targetProof: { token: target.token } }
    });
    expect(missingConfirm.statusCode).toBe(404);
    expect(errorCode(missingConfirm)).toBe('MERGE_PLAN_NOT_FOUND');
  });

  it('rejects malformed and unsupported envelopes before touching the port', async () => {
    const w = await world();
    const target = await w.seed('route-target');
    const source = await w.seed('route-source');
    const malformed = await w.app.inject({
      method: 'POST',
      url: '/api/v1/account-merges',
      payload: { sourceProof: { token: source.token } }
    });
    expect(malformed.statusCode).toBe(400);
    expect(errorCode(malformed)).toBe('INVALID_REQUEST');
    // Strict DTOs: an undeclared field is a client bug, not silently ignored.
    const extra = await w.app.inject({
      method: 'POST',
      url: '/api/v1/account-merges',
      payload: {
        sourceProof: { token: source.token },
        targetProof: { token: target.token },
        survivor: 'remote'
      }
    });
    expect(extra.statusCode).toBe(400);
    expect(errorCode(extra)).toBe('INVALID_REQUEST');
    // Unsupported protocol versions are refused inside parse, before any port
    // call — the merge ledger stays empty.
    const versioned = await w.app.inject({
      method: 'POST',
      url: '/api/v1/account-merges',
      payload: {
        protocolVersion: 2,
        sourceProof: { token: source.token },
        targetProof: { token: target.token }
      }
    });
    expect(versioned.statusCode).toBe(400);
    expect(errorCode(versioned)).toBe('connection_version_unsupported');
    expect(await w.plans()).toBe(0);
  });

  it('mounts nothing when the composition omits the merge port', async () => {
    await worldSchema();
    const app = Fastify();
    cleanup.push(() => app.close());
    registerConnectionTransportRoutes(app, {
      connections: connectionsStub,
      readToken: () => null
    });
    await app.ready();
    const propose = await app.inject({
      method: 'POST',
      url: '/api/v1/account-merges',
      payload: { sourceProof: { token: 'a' }, targetProof: { token: 'b' } }
    });
    expect(propose.statusCode).toBe(404);
    expect(
      (await app.inject({ method: 'GET', url: `/api/v1/account-merges/${newEntityId()}` }))
        .statusCode
    ).toBe(404);
    // The identityClaim view is likewise composition-injected; absent ⇒ 404.
    expect(
      (await app.inject({ method: 'GET', url: '/api/v1/connections/identity-claim' })).statusCode
    ).toBe(404);
  });
});
