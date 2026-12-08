/**
 * Acceptance source for A01's G4-1 fix (`sync-transport.ts` fail-open), the
 * T1 channel decision order, and the ruling `a01-ruling-a02-g4-g5.md`
 * §一.1/§一.2/§一.3 (matrix R44, owner A02).
 *
 * E1 (must be RED before the fix): a host without `claims.authorizer` that
 *    receives `claimControl` refuses 403 `claim_control_unsupported`,
 *    executor zero calls, plan store never read (the guard sits after
 *    `parse`/`!body` and BEFORE `claims.store.read`; pre-fix this returns
 *    200/completed because the authorize branch is silently skipped).
 * E2 (RED before the authorizer/route pair lands): with the real authorizer,
 *    an unmaterialized remote token refuses 403
 *    `claim_remote_proof_unresolvable` BEFORE any merge write — the raw
 *    `MERGE_PROOF_REQUIRED` is an identity-internal word and must not leak.
 * E3: import the remote session first (the desktop's `imports` step — the
 *    SAME authorizer method the composition calls, no second path), then a
 *    survivor-'remote' claim retires the local side and repairs the default
 *    pointer: three receipts, one history row, merged status, revoked
 *    sessions, unusable:merged credential, pointer on the survivor.
 * E4: a refused authorization stops the channel — executor zero calls, zero
 *    merge rows.
 * E5: a same-input replay converges to `already_claimed`: one plan, one
 *    history row, no duplicate retirement (survivor 'local' keeps the local
 *    proof live, which is what makes the replay resolvable).
 *
 * E2–E5 use the REAL SQLite identity stores in a temporary owner database;
 * only the claim-plan store and sync executor (A03 shapes) are structural
 * fakes — this suite asserts route + identity behavior, not sync-step
 * internals.
 */

import { randomBytes } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import Fastify, { type FastifyInstance } from 'fastify';
import { newEntityId } from '@keeco/ids';
import { SqliteDatabase } from '@keeco/storage';
import {
  AccountClaimAuthorizer,
  openSqliteAccountIdentityStore,
  type SqliteOwnerDatabase
} from '@keeco/identity';
import type { AccountClaimPlanStore } from '@keeco/session';
import { registerSyncTransportRoutes } from '../apps/api/src/sync-transport.js';

const TENANT = 'tenant-claim';
const USER = 'user-1';
const PLAN_ID = 'account-claim:stored0000000000';
const REMOTE = { accountId: 'acct-remote', attestedBy: 'cloud', attestation: 'att-1' };

const apps: FastifyInstance[] = [];
afterAll(async () => {
  for (const instance of apps) await instance.close().catch(() => undefined);
});

const storedPlan = (accountId: string) => ({
  planId: PLAN_ID,
  tenantId: TENANT,
  from: { principal: { type: 'user', id: USER }, accountId },
  to: { principal: { type: 'user', id: 'user-remote' }, accountId: REMOTE.accountId },
  createdAt: new Date().toISOString(),
  steps: [],
  digest: 'sha256:stored-plan-digest'
});

// ---------------------------------------------------------------------------
// E1: bare route host without the authorizer face (structural fakes only).
// ---------------------------------------------------------------------------

async function bootWithoutAuthorizer(): Promise<{
  app: FastifyInstance;
  executed: () => number;
  reads: () => number;
}> {
  const app = Fastify();
  apps.push(app);
  const state = { execute: 0, read: 0 };
  const accountId = newEntityId();
  const plan = storedPlan(accountId);
  const store = {
    create: async () => 'created',
    read: async (planId: string) => {
      state.read += 1;
      return planId === plan.planId ? (plan as never) : null;
    },
    listReceipts: async () => [],
    recordReceipt: async () => 'recorded'
  } as unknown as AccountClaimPlanStore;
  registerSyncTransportRoutes(app, {
    service: {} as never,
    handoffStore: {} as never,
    claims: {
      store,
      executor: {
        execute: async () => {
          state.execute += 1;
          return { planId: plan.planId, status: 'completed', receipts: [] };
        }
      } as never
    },
    resolvePrincipal: () => ({
      tenantId: TENANT,
      principal: { type: 'user', id: USER },
      accountId
    })
  });
  await app.ready();
  return { app, executed: () => state.execute, reads: () => state.read };
}

// ---------------------------------------------------------------------------
// E2–E5: the real identity authority in a temporary SQLite owner database.
// ---------------------------------------------------------------------------

interface World {
  app: FastifyInstance;
  db: SqliteOwnerDatabase;
  accountId: string;
  /** The live local session token minted by the default bootstrap. */
  localToken: string;
  claims: AccountClaimAuthorizer;
  executed: () => number;
  count: (sql: string, params?: import('@keeco/storage').SqliteValue[]) => Promise<number>;
  scalar: (sql: string, params?: import('@keeco/storage').SqliteValue[]) => Promise<string>;
  dispose: () => Promise<void>;
}

async function world(): Promise<World> {
  const directory = await mkdtemp(join(tmpdir(), 'keeco-claim-channel-'));
  const db = await SqliteDatabase.open(join(directory, 'keeco.sqlite3'));
  const accounts = await openSqliteAccountIdentityStore(db, {
    sessionTtlMs: 10 * 60_000,
    rememberMeTtlMs: 60 * 60_000
  });
  const claims = await AccountClaimAuthorizer.open(db, { accounts });
  const local = await accounts.localDefault({
    ip: '127.0.0.1',
    userAgent: 'keeco-claim-channel',
    deviceKey: 'device-local'
  });
  const accountId = local.login.principal.authentication.accountId;
  const localToken = local.login.token;
  const plan = storedPlan(accountId);
  const state = { execute: 0 };
  const store = {
    create: async () => 'created',
    read: async (planId: string) => (planId === plan.planId ? (plan as never) : null),
    listReceipts: async () => [],
    recordReceipt: async () => 'recorded'
  } as unknown as AccountClaimPlanStore;
  const app = Fastify();
  apps.push(app);
  registerSyncTransportRoutes(app, {
    service: {} as never,
    handoffStore: {} as never,
    claims: {
      store,
      executor: {
        execute: async () => {
          state.execute += 1;
          return { planId: plan.planId, status: 'completed', receipts: [] };
        }
      } as never,
      authorizer: claims
    },
    resolvePrincipal: () => ({
      tenantId: TENANT,
      principal: { type: 'user', id: USER },
      accountId
    })
  });
  await app.ready();
  const scalar = async (sql: string, params: import('@keeco/storage').SqliteValue[] = []) =>
    String((await db.query(sql, params)).rows[0]?.['value'] ?? '');
  return {
    app,
    db,
    accountId,
    localToken,
    claims,
    executed: () => state.execute,
    count: async (sql, params = []) => Number(await scalar(sql, params)),
    scalar,
    dispose: async () => {
      try {
        await db.close();
      } finally {
        await rm(directory, { recursive: true, force: true });
      }
    }
  };
}

/** Material facts the desktop receives for one claim (token is plaintext-once). */
const remoteMaterial = () => ({
  accountId: newEntityId(),
  token: `acs_${randomBytes(32).toString('base64url')}`,
  expiresAt: new Date(Date.now() + 60 * 60_000).toISOString()
});

describe('data: account-claim execute channel (G4 fail-closed + T1 order)', () => {
  it('E1: refuses claimControl on a host without an authorizer (fail-open is red before the fix)', async () => {
    const { app, executed, reads } = await bootWithoutAuthorizer();
    const accountId = newEntityId();
    const response = await app.inject({
      method: 'POST',
      url: '/api/v1/account-claims/execute',
      payload: {
        plan: storedPlan(accountId),
        claimControl: {
          localToken: 'tok-l',
          remoteToken: 'tok-r',
          remote: REMOTE,
          survivor: 'local'
        }
      }
    });
    // Pre-fix: 200 + executor called once (the authorize branch is skipped).
    expect(response.statusCode).toBe(403);
    expect((response.json() as { error: { code: string } }).error.code).toBe(
      'claim_control_unsupported'
    );
    expect(executed()).toBe(0);
    // The guard runs before the plan is even read: nothing to execute, nothing disclosed.
    expect(reads()).toBe(0);
  });

  it('E2: an unmaterialized remote token refuses before any merge write', async () => {
    const w = await world();
    try {
      const response = await w.app.inject({
        method: 'POST',
        url: '/api/v1/account-claims/execute',
        payload: {
          plan: storedPlan(w.accountId),
          claimControl: {
            localToken: w.localToken,
            remoteToken: remoteMaterial().token,
            remote: REMOTE,
            survivor: 'local'
          }
        }
      });
      expect(response.statusCode).toBe(403);
      expect((response.json() as { error: { code: string } }).error.code).toBe(
        'claim_remote_proof_unresolvable'
      );
      // Strictly before propose: the merge ledger gained nothing.
      expect(await w.count('SELECT COUNT(*) AS value FROM identity_account_merge_plans')).toBe(0);
      expect(await w.count('SELECT COUNT(*) AS value FROM identity_account_id_history')).toBe(0);
      expect(w.executed()).toBe(0);
    } finally {
      await w.dispose();
    }
  });

  it('E3: import first, then a survivor-remote claim retires the local side and repairs the pointer', async () => {
    const w = await world();
    try {
      const remote = remoteMaterial();
      // The desktop's `imports` step is THIS authorizer method — the same
      // one `imports.ensureImported` delegates to in the composition.
      await w.claims.importClaimedAccount({
        accountId: remote.accountId,
        email: `remote.${remote.accountId}@claim.test`,
        displayName: 'remote',
        attestedBy: REMOTE.attestedBy,
        session: {
          token: remote.token,
          expiresAt: remote.expiresAt,
          deviceKey: 'device-remote',
          userAgent: 'claim-import',
          ip: '127.0.0.1'
        }
      });
      const response = await w.app.inject({
        method: 'POST',
        url: '/api/v1/account-claims/execute',
        payload: {
          plan: storedPlan(w.accountId),
          claimControl: {
            localToken: w.localToken,
            remoteToken: remote.token,
            remote: { ...REMOTE, accountId: remote.accountId },
            survivor: 'remote'
          }
        }
      });
      expect(response.statusCode).toBe(200);
      // Receipted forward execution: all three steps, one history row.
      expect(await w.count('SELECT COUNT(*) AS value FROM identity_account_merge_receipts')).toBe(
        3
      );
      expect(
        await w.count(
          'SELECT COUNT(*) AS value FROM identity_account_id_history WHERE old_account_id=?',
          [w.accountId]
        )
      ).toBe(1);
      expect(
        await w.scalar('SELECT status AS value FROM identity_accounts WHERE id=?', [w.accountId])
      ).toBe('merged');
      expect(
        await w.scalar(
          'SELECT password_hash AS value FROM identity_account_credentials WHERE account_id=?',
          [w.accountId]
        )
      ).toBe('unusable:merged');
      expect(
        await w.count(
          'SELECT COUNT(*) AS value FROM identity_account_sessions WHERE account_id=? AND revoked_at IS NULL',
          [w.accountId]
        )
      ).toBe(0);
      // I02: the device default follows the survivor instead of bricking.
      expect(
        await w.scalar('SELECT account_id AS value FROM identity_local_defaults WHERE singleton=1')
      ).toBe(remote.accountId);
      expect(
        await w.scalar(
          'SELECT password_hash AS value FROM identity_account_credentials WHERE account_id=?',
          [remote.accountId]
        )
      ).toBe('unusable:local-default');
      expect(w.executed()).toBe(1);
    } finally {
      await w.dispose();
    }
  });

  it('E4: a refused authorization never reaches the executor', async () => {
    const w = await world();
    try {
      const response = await w.app.inject({
        method: 'POST',
        url: '/api/v1/account-claims/execute',
        payload: {
          plan: storedPlan(w.accountId),
          // A dead local proof is a typed refusal — never a silent pass-through.
          claimControl: {
            localToken: 'acs_does_not_resolve',
            remoteToken: 'tok-r',
            remote: REMOTE,
            survivor: 'local'
          }
        }
      });
      expect(response.statusCode).toBe(403);
      expect((response.json() as { error: { code: string } }).error.code).toBe(
        'claim_authorization_refused'
      );
      expect(w.executed()).toBe(0);
      expect(await w.count('SELECT COUNT(*) AS value FROM identity_account_merge_plans')).toBe(0);
    } finally {
      await w.dispose();
    }
  });

  it('E5: a same-input replay converges to already_claimed without a second plan', async () => {
    const w = await world();
    try {
      const remote = remoteMaterial();
      await w.claims.importClaimedAccount({
        accountId: remote.accountId,
        email: `remote.${remote.accountId}@claim.test`,
        displayName: 'remote',
        attestedBy: REMOTE.attestedBy,
        session: { token: remote.token, expiresAt: remote.expiresAt, deviceKey: 'device-remote' }
      });
      const control = {
        localToken: w.localToken,
        remoteToken: remote.token,
        remote: { ...REMOTE, accountId: remote.accountId },
        survivor: 'local' as const
      };
      const first = await w.app.inject({
        method: 'POST',
        url: '/api/v1/account-claims/execute',
        payload: { plan: storedPlan(w.accountId), claimControl: control }
      });
      expect(first.statusCode).toBe(200);
      // The local side survived, so its proof still resolves: the replay is
      // the recorded outcome, not a fresh merge (already_claimed inside).
      const replay = await w.app.inject({
        method: 'POST',
        url: '/api/v1/account-claims/execute',
        payload: { plan: storedPlan(w.accountId), claimControl: control }
      });
      expect(replay.statusCode).toBe(200);
      expect(await w.count('SELECT COUNT(*) AS value FROM identity_account_merge_plans')).toBe(1);
      expect(await w.count('SELECT COUNT(*) AS value FROM identity_account_id_history')).toBe(1);
      expect(
        await w.scalar('SELECT status AS value FROM identity_accounts WHERE id=?', [
          remote.accountId
        ])
      ).toBe('merged');
      // The sync steps run under both drives; they are the executor's own
      // idempotent ledger, not a second identity merge.
      expect(w.executed()).toBe(2);
    } finally {
      await w.dispose();
    }
  });
});
