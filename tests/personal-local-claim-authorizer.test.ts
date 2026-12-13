import { describe, expect, it } from 'vitest';
import { randomBytes } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { newEntityId } from '@keeco/ids';
import { SqliteDatabase } from '@keeco/storage';
import {
  ACCOUNT_MERGE_STEPS,
  AccountClaimAuthorizer,
  AccountMergeError,
  openSqliteAccountIdentityStore,
  openSqliteAccountMergeStore,
  hashSessionToken,
  type AccountMergeExecution,
  type AccountMergePlanView,
  type AccountMergePort,
  type AccountMergeProof,
  type AccountMergeResolution,
  type AccountPrincipal,
  type SqliteOwnerDatabase,
  type SqliteOwnerStatement
} from '@keeco/identity';

/**
 * B-batch claim decision face (five-agent doc: A02 设备绑定、认领、冲突证明
 * 与撤销; the identity half of I14) — sources only, never executed during
 * development. Real proofs + real merge drive the proven paths end to end in
 * isolated temporary databases; a recording merge stub proves the refused and
 * idempotent paths propose NOTHING and that a concurrent drive converges to
 * the recorded outcome instead of surfacing a 4xx.
 *
 * Acceptance anchors: I14 (proofs decide, never self-reported ids; conflict
 * isolated behind typed refusals), I04/I15 (the drive is the receipted merge
 * port — retired side dead, survivor untouched, no permission merging), I02
 * (survivor 'remote' repairs the device default pointer instead of bricking
 * localDefault()).
 *
 * Re-drive semantics: a repeat claim converges to already_claimed while the
 * SURVIVOR's proof still resolves (survivor 'local' — the common preference);
 * after survivor 'remote' the local sessions are revoked by the merge itself,
 * so same-input retries honestly refuse local_proof_invalid and completion is
 * read from the route's claim plan instead.
 */

const metadata = (deviceKey?: string) => ({
  ip: '127.0.0.1',
  userAgent: 'keeco-claim-test',
  deviceKey
});

/** Same seeded shape as the merge protocol test: the identity a cloud
 * registration arrives as locally — rows + device + live session, never a
 * self-reported id. */
async function seedAccount(db: SqliteOwnerDatabase, deviceKey: string) {
  const accountId = newEntityId();
  const deviceId = newEntityId();
  const sessionId = newEntityId();
  const token = `acs_${randomBytes(32).toString('base64url')}`;
  const now = new Date().toISOString();
  const expiresAt = new Date(Date.now() + 60 * 60_000).toISOString();
  const statements: SqliteOwnerStatement[] = [
    {
      sql: "INSERT INTO identity_accounts(id,authentication_mode,status,created_at) VALUES (?,?,'active',?)",
      params: [accountId, 'account', now]
    },
    {
      sql: "INSERT INTO identity_account_credentials(account_id,email,display_name,password_hash,version,created_at,updated_at) VALUES (?,?,'side','unusable:side',1,?,?)",
      params: [accountId, `side.${accountId}@claim.test`, now, now]
    },
    {
      sql: 'INSERT INTO identity_login_devices(id,account_id,key_hash,user_agent,first_ip,last_ip,first_login_at,last_login_at,last_seen_at,is_primary) VALUES (?,?,?,?,?,?,?,?,?,1)',
      params: [
        deviceId,
        accountId,
        hashSessionToken(deviceKey),
        'seeded',
        null,
        null,
        now,
        now,
        now
      ]
    },
    {
      sql: "INSERT INTO identity_device_credential_generations(id,device_id,generation,key_hash,issued_at,expires_at,issued_via,retired_at) VALUES (?,?,1,?,?,NULL,'seed',NULL)",
      params: [newEntityId(), deviceId, hashSessionToken(deviceKey), now]
    },
    {
      sql: "INSERT INTO identity_account_sessions(id,account_id,credential_version,token_hash,remember_me,expires_at,ip,user_agent,device_id,authenticated_by,created_at) VALUES (?,?,1,?,0,?,?,?,?,'seed',?)",
      params: [
        sessionId,
        accountId,
        hashSessionToken(token),
        expiresAt,
        null,
        'seeded',
        deviceId,
        now
      ]
    }
  ];
  await db.transaction(statements);
  return { accountId, token };
}

async function openAuthority() {
  const directory = await mkdtemp(join(tmpdir(), 'keeco-claim-authorizer-'));
  const db = await SqliteDatabase.open(join(directory, 'keeco.sqlite3'));
  const accounts = await openSqliteAccountIdentityStore(db, {
    sessionTtlMs: 10 * 60_000,
    rememberMeTtlMs: 60 * 60_000
  });
  const claims = await AccountClaimAuthorizer.open(db, { accounts });
  // A second merge view over the same database for resolution assertions.
  const resolver = async (token: string): Promise<{ accountId: string } | null> => {
    const principal: AccountPrincipal | null = await accounts.resolve(token);
    return principal ? { accountId: principal.authentication.accountId } : null;
  };
  const merges = await openSqliteAccountMergeStore(db, resolver);
  const scalar = async (sql: string, params: import('@keeco/storage').SqliteValue[]) =>
    String((await db.query(sql, params)).rows[0]?.['value'] ?? '');
  return {
    db,
    accounts,
    claims,
    merges,
    mergeView: (merge: AccountMergePort) => AccountClaimAuthorizer.open(db, { accounts, merge }),
    defaultPointer: () =>
      scalar('SELECT account_id AS value FROM identity_local_defaults WHERE singleton=1', []),
    credentialHash: (accountId: string) =>
      scalar('SELECT password_hash AS value FROM identity_account_credentials WHERE account_id=?', [
        accountId
      ]),
    auditCount: (action: string) =>
      scalar('SELECT COUNT(*) AS value FROM identity_audit_log WHERE action=?', [action]),
    seed: (deviceKey: string) => seedAccount(db, deviceKey),
    cleanup: async () => {
      try {
        await db.close();
      } finally {
        await rm(directory, { recursive: true, force: true });
      }
    }
  };
}

/** Stub merge port: counts proposals, resolves nothing by default, and can be
 * taught to fail execute exactly once (the concurrent-drive race). */
function recordingMerge(
  overrides: {
    resolution?: (accountId: string) => AccountMergeResolution | null;
    executeError?: () => AccountMergeError | null;
  } = {}
): AccountMergePort & { readonly proposeCalls: number } {
  const state = { propose: 0 };
  const planView = (): AccountMergePlanView => ({
    planId: 'plan-stub',
    sourceAccountId: 'stub-source',
    targetAccountId: 'stub-target',
    status: 'proposed',
    note: null,
    proposedAt: '',
    confirmedAt: null,
    cancelledAt: null,
    completedAt: null,
    receipts: []
  });
  return {
    get proposeCalls() {
      return state.propose;
    },
    async propose(_input: {
      sourceProof: AccountMergeProof;
      targetProof: AccountMergeProof;
      note?: string;
    }): Promise<AccountMergePlanView> {
      state.propose += 1;
      return planView();
    },
    async confirm(): Promise<AccountMergePlanView> {
      return planView();
    },
    async cancel(): Promise<AccountMergePlanView> {
      return planView();
    },
    async execute(_input: { planId: string }): Promise<AccountMergeExecution> {
      const error = overrides.executeError?.() ?? null;
      if (error) throw error;
      return { ...planView(), executed: [...ACCOUNT_MERGE_STEPS] };
    },
    async plan(): Promise<AccountMergePlanView | null> {
      return null;
    },
    async resolveAccountId(accountId: string): Promise<AccountMergeResolution | null> {
      return overrides.resolution ? overrides.resolution(accountId) : null;
    }
  };
}

describe('data: personal local first-cloud-claim decision face', () => {
  it('drives a proven claim to the chosen survivor with receipted steps and retires the other side (claim face)', async () => {
    const ctx = await openAuthority();
    try {
      const local = await ctx.accounts.localDefault(metadata('device-a'));
      const side = await ctx.seed('side-key');
      const localId = local.login.principal.authentication.accountId;

      const outcome = await ctx.claims.authorizeClaim({
        localToken: local.login.token,
        remote: { accountId: side.accountId, attestedBy: 'cloud-authority', attestation: 'opaque' },
        survivor: 'local',
        remoteToken: side.token
      });

      expect(outcome.kind).toBe('merged');
      if (outcome.kind !== 'merged') return;
      expect(outcome.survivorAccountId).toBe(localId);
      expect(outcome.plan.note).toBe('account-claim');
      expect(outcome.plan.sourceAccountId).toBe(side.accountId);
      expect(outcome.plan.targetAccountId).toBe(localId);
      expect(outcome.plan.executed).toEqual([...ACCOUNT_MERGE_STEPS]);
      // The retired side is dead; the survivor keeps its own live session.
      expect(await ctx.accounts.resolve(side.token)).toBeNull();
      expect((await ctx.accounts.resolve(local.login.token))?.authentication.accountId).toBe(
        localId
      );
      // Historical references resolve to the survivor forever after.
      expect((await ctx.merges.resolveAccountId(side.accountId))?.accountId).toBe(localId);
      // The default pointer never moved: the survivor was the local side.
      expect(await ctx.defaultPointer()).toBe(localId);
    } finally {
      await ctx.cleanup();
    }
  });

  it('refuses unproven, incomplete, self and attestation-only requests without proposing any merge (claim face)', async () => {
    const ctx = await openAuthority();
    try {
      const local = await ctx.accounts.localDefault(metadata('device-a'));
      const side = await ctx.seed('side-key');
      const localId = local.login.principal.authentication.accountId;
      const merge = recordingMerge();
      const claims = await ctx.mergeView(merge);

      // Dead local proof: typed refusal, no account id leaked.
      const unproven = await claims.authorizeClaim({
        localToken: 'acs_does_not_resolve',
        remote: { accountId: side.accountId, attestedBy: 'cloud-authority', attestation: 'opaque' },
        survivor: 'local',
        remoteToken: side.token
      });
      expect(unproven).toEqual({ kind: 'refused', reason: 'local_proof_invalid' });

      // Incomplete remote attestation: local id known, still no merge proposed.
      const incomplete = await claims.authorizeClaim({
        localToken: local.login.token,
        remote: { accountId: side.accountId, attestedBy: 'cloud-authority', attestation: '' },
        survivor: 'local',
        remoteToken: side.token
      });
      expect(incomplete).toEqual({
        kind: 'refused',
        reason: 'remote_attestation_missing',
        localAccountId: localId
      });

      // Claiming the account you already hold is a self-claim, not a merge.
      const selfClaim = await claims.authorizeClaim({
        localToken: local.login.token,
        remote: { accountId: localId, attestedBy: 'cloud-authority', attestation: 'opaque' },
        survivor: 'local',
        remoteToken: side.token
      });
      expect(selfClaim).toEqual({
        kind: 'refused',
        reason: 'claim_same_account',
        localAccountId: localId
      });

      // An attestation proves eligibility, never control of the remote side.
      const attestationOnly = await claims.authorizeClaim({
        localToken: local.login.token,
        remote: { accountId: side.accountId, attestedBy: 'cloud-authority', attestation: 'opaque' },
        survivor: 'local'
      });
      expect(attestationOnly).toEqual({
        kind: 'refused',
        reason: 'claim_remote_proof_required',
        localAccountId: localId
      });

      expect(merge.proposeCalls).toBe(0);
    } finally {
      await ctx.cleanup();
    }
  });

  it('re-drives an already-claimed pair to the recorded outcome with no second plan (claim face)', async () => {
    const ctx = await openAuthority();
    try {
      const local = await ctx.accounts.localDefault(metadata('device-a'));
      const side = await ctx.seed('side-key');
      const localId = local.login.principal.authentication.accountId;
      const mergedAt = new Date().toISOString();
      const merge = recordingMerge({
        resolution: (accountId) =>
          accountId === side.accountId ? { accountId: localId, mergedAt } : null
      });
      const claims = await ctx.mergeView(merge);

      const outcome = await claims.authorizeClaim({
        localToken: local.login.token,
        remote: { accountId: side.accountId, attestedBy: 'cloud-authority', attestation: 'opaque' },
        survivor: 'local',
        remoteToken: side.token
      });
      expect(outcome).toEqual({ kind: 'already_claimed', survivorAccountId: localId, mergedAt });
      expect(merge.proposeCalls).toBe(0);
    } finally {
      await ctx.cleanup();
    }
  });

  it('converges to already_claimed when a concurrent drive wins the race (claim face)', async () => {
    const ctx = await openAuthority();
    try {
      const local = await ctx.accounts.localDefault(metadata('device-a'));
      const side = await ctx.seed('side-key');
      const localId = local.login.principal.authentication.accountId;
      const mergedAt = new Date().toISOString();
      const race = { lost: false };
      const merge = recordingMerge({
        resolution: (accountId) =>
          race.lost && accountId === side.accountId ? { accountId: localId, mergedAt } : null,
        executeError: () => {
          race.lost = true;
          return new AccountMergeError('MERGE_HISTORY_CONFLICT', 409);
        }
      });
      const claims = await ctx.mergeView(merge);

      const outcome = await claims.authorizeClaim({
        localToken: local.login.token,
        remote: { accountId: side.accountId, attestedBy: 'cloud-authority', attestation: 'opaque' },
        survivor: 'local',
        remoteToken: side.token
      });
      // The concurrent winner's recorded merge IS this claim's outcome.
      expect(outcome).toEqual({ kind: 'already_claimed', survivorAccountId: localId, mergedAt });
      expect(merge.proposeCalls).toBe(1);
    } finally {
      await ctx.cleanup();
    }
  });

  it('keeps the cloud-registered survivor and repairs the device default pointer to it (claim face)', async () => {
    const ctx = await openAuthority();
    try {
      const local = await ctx.accounts.localDefault(metadata('device-a'));
      const side = await ctx.seed('side-key');
      const localId = local.login.principal.authentication.accountId;

      const outcome = await ctx.claims.authorizeClaim({
        localToken: local.login.token,
        remote: { accountId: side.accountId, attestedBy: 'cloud-authority', attestation: 'opaque' },
        survivor: 'remote',
        remoteToken: side.token
      });

      expect(outcome.kind).toBe('merged');
      if (outcome.kind !== 'merged') return;
      expect(outcome.survivorAccountId).toBe(side.accountId);
      // The local side was retired; the cloud-registered side stays live.
      expect(await ctx.accounts.resolve(local.login.token)).toBeNull();
      expect((await ctx.accounts.resolve(side.token))?.authentication.accountId).toBe(
        side.accountId
      );
      expect((await ctx.merges.resolveAccountId(localId))?.accountId).toBe(side.accountId);
      // I02 repair: the device default now names the survivor, in the
      // local-default login shape, exactly once on the audit trail.
      expect(await ctx.defaultPointer()).toBe(side.accountId);
      expect(await ctx.credentialHash(side.accountId)).toBe('unusable:local-default');
      expect(await ctx.auditCount('account.claim.default_repair')).toBe('1');

      // Re-drive semantics after the LOCAL side was retired: its sessions are
      // revoked, so the same inputs can only refuse local_proof_invalid — the
      // recorded outcome is read from the route's claim plan (or the ledger),
      // and the repair is never re-applied (audit count unchanged).
      const again = await ctx.claims.authorizeClaim({
        localToken: local.login.token,
        remote: { accountId: side.accountId, attestedBy: 'cloud-authority', attestation: 'opaque' },
        survivor: 'remote',
        remoteToken: side.token
      });
      expect(again.kind).toBe('refused');
      if (again.kind !== 'refused') return;
      expect(again.reason).toBe('local_proof_invalid');
      expect(await ctx.auditCount('account.claim.default_repair')).toBe('1');
    } finally {
      await ctx.cleanup();
    }
  });

  it('leaves a real password hash untouched when repairing the default pointer (claim face)', async () => {
    const ctx = await openAuthority();
    try {
      const local = await ctx.accounts.localDefault(metadata('device-a'));
      const side = await ctx.seed('side-key');
      const realHash = 'argon2id$real$credential$never$overwrite';
      await ctx.db.transaction([
        {
          sql: 'UPDATE identity_account_credentials SET password_hash=? WHERE account_id=?',
          params: [realHash, side.accountId]
        }
      ]);

      const outcome = await ctx.claims.authorizeClaim({
        localToken: local.login.token,
        remote: { accountId: side.accountId, attestedBy: 'cloud-authority', attestation: 'opaque' },
        survivor: 'remote',
        remoteToken: side.token
      });
      expect(outcome.kind).toBe('merged');
      // Pointer repaired, real credential NOT flattened into the marker family.
      expect(await ctx.defaultPointer()).toBe(side.accountId);
      expect(await ctx.credentialHash(side.accountId)).toBe(realHash);
    } finally {
      await ctx.cleanup();
    }
  });

  it('imports the claimed account completely and the full claim loop leaves localDefault() working (claim face)', async () => {
    const ctx = await openAuthority();
    try {
      const local = await ctx.accounts.localDefault(metadata('device-a'));
      const localId = local.login.principal.authentication.accountId;
      const remoteId = newEntityId();
      const remoteToken = `acs_${randomBytes(32).toString('base64url')}`;
      const remoteDeviceKey = `kdev_${randomBytes(24).toString('base64url')}`;

      // 1. Import the cloud-registered account's complete local shape, with
      //    the session material the authenticated route holds for it.
      const imported = await ctx.claims.importClaimedAccount({
        accountId: remoteId,
        attestedBy: 'cloud-authority',
        session: {
          token: remoteToken,
          expiresAt: new Date(Date.now() + 60 * 60_000).toISOString(),
          deviceKey: remoteDeviceKey,
          userAgent: 'cloud-claim'
        }
      });
      expect(imported).toEqual({ accountId: remoteId, created: true, completed: true });
      // The imported token resolves through the account authority — the
      // remote proof is a live local proof now.
      expect((await ctx.accounts.resolve(remoteToken))?.authentication.accountId).toBe(remoteId);

      // 2. Idempotent re-import: no second rows, no ownership rewrite.
      const again = await ctx.claims.importClaimedAccount({
        accountId: remoteId,
        attestedBy: 'cloud-authority'
      });
      expect(again).toEqual({ accountId: remoteId, created: false, completed: true });
      expect(await ctx.auditCount('account.claim.import')).toBe('2');

      // 3. Drive the claim with the cloud-registered side as survivor.
      const outcome = await ctx.claims.authorizeClaim({
        localToken: local.login.token,
        remote: { accountId: remoteId, attestedBy: 'cloud-authority', attestation: 'opaque' },
        survivor: 'remote',
        remoteToken
      });
      expect(outcome.kind).toBe('merged');
      expect(await ctx.defaultPointer()).toBe(remoteId);

      // 4. THE loop-closing assertion: the device's next local bootstrap logs
      //    into the survivor — account row, owner user and personal tenant
      //    were all materialized by the import (not just the pointer moved).
      const rebooted = await ctx.accounts.localDefault(metadata('device-a'));
      expect(rebooted.login.principal.authentication.accountId).toBe(remoteId);
      expect(rebooted.tenantId).toBeTruthy();
      // The retired local id resolves to the survivor forever after.
      expect((await ctx.merges.resolveAccountId(localId))?.accountId).toBe(remoteId);
    } finally {
      await ctx.cleanup();
    }
  });

  it('refuses to import without an account id (claim face)', async () => {
    const ctx = await openAuthority();
    try {
      await expect(
        ctx.claims.importClaimedAccount({ accountId: '', attestedBy: 'cloud-authority' })
      ).rejects.toMatchObject({
        name: 'AccountClaimImportError',
        code: 'claim_import_account_required'
      });
    } finally {
      await ctx.cleanup();
    }
  });
});
