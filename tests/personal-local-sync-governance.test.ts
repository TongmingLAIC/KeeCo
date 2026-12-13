import { ensureTestLocalOwner } from './helpers/local-owner.js';
import { describe, expect, it } from 'vitest';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { newEntityId } from '@keeco/ids';
import { SqliteDatabase } from '@keeco/storage';
import { sqliteEngine } from '@keeco/storage/driver';
import {
  openSqliteAccountClaimProofs,
  openSqliteAccountIdentityStore,
  openSqliteCatalogOwnerResolver,
  openSqliteHandoffGovernance,
  openSqliteMaterialPolicy,
  SqlIdentityAuditWriter,
  SqlIdentityTransactor,
  type AccountUseCaseMetadata
} from '@keeco/identity';

/**
 * Identity-owned sync-plane ports (EC-05): the account resolver behind
 * A03's CatalogOwnerResolver, handoff governance, material policy, and the
 * provenSameHuman claim judgment. Sources only, never executed during
 * development; one temporary owner database per test.
 *
 * Acceptance anchors: I08/I16 (enterprise resources keep enterprise
 * authority; personal data moves freely), I19 (historical account ids keep
 * resolving), I14 (claim refuses without proven identity; no auto swap),
 * S-items for governance re-verification (fail-closed, monotone revision).
 */

const metadata = (): AccountUseCaseMetadata => ({
  ip: '127.0.0.1',
  userAgent: 'keeco-sync-governance-test'
});

async function openAuthority() {
  const directory = await mkdtemp(join(tmpdir(), 'keeco-sync-governance-'));
  const db = await SqliteDatabase.open(join(directory, 'keeco.sqlite3'));
  let clock = new Date('2026-10-17T10:00:00.000Z');
  const accounts = await openSqliteAccountIdentityStore(db, {
    sessionTtlMs: 30 * 60_000,
    rememberMeTtlMs: 30 * 60_000,
    now: () => clock
  });
  const resolver = await openSqliteCatalogOwnerResolver(db);
  const governance = await openSqliteHandoffGovernance(db);
  const material = await openSqliteMaterialPolicy(db, { now: () => clock });
  const claimProofs = await openSqliteAccountClaimProofs(db, {
    accounts,
    now: () => clock
  });
  const cleanup = async () => {
    try {
      await db.close();
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  };
  return {
    db,
    accounts,
    resolver,
    governance,
    material,
    claimProofs,
    cleanup,
    advance(ms: number) {
      clock = new Date(clock.getTime() + ms);
    }
  };
}

describe('data: personal local catalog owner resolver', () => {
  it('resolves only the verified host scope and creates no account', async () => {
    const ctx = await openAuthority();
    try {
      const owner = await ensureTestLocalOwner(ctx.db);
      expect(await ctx.resolver.resolveOwnerId(owner.tenantId, owner.userId)).toBe(owner.ownerId);
      expect(await ctx.resolver.resolveOwnerId(newEntityId(), owner.userId)).toBeNull();
      expect(await ctx.resolver.resolveOwnerId(owner.tenantId, newEntityId())).toBeNull();
      expect((await ctx.db.query('SELECT id FROM identity_accounts')).rows).toEqual([]);
    } finally {
      await ctx.cleanup();
    }
  });

  it('migrates the legacy scope without returning its old account as the owner', async () => {
    const ctx = await openAuthority();
    try {
      const login = await ctx.accounts.localDefault(metadata());
      const accountId = login.login.principal.authentication.accountId;
      const user = await ctx.accounts.ownerUser(accountId);
      if (!user) throw new Error('Expected legacy owner');
      expect(await ctx.resolver.resolveOwnerId(user.tenantId, user.userId)).toBeNull();
      const owner = await ensureTestLocalOwner(ctx.db);
      expect(owner.tenantId).toBe(user.tenantId);
      expect(owner.userId).toBe(user.userId);
      expect(owner.ownerId).not.toBe(accountId);
      expect(await ctx.resolver.resolveOwnerId(user.tenantId, user.userId)).toBe(owner.ownerId);
      expect(
        (
          await ctx.db.query('SELECT owner_id FROM host_owner_legacy_accounts WHERE account_id=?', [
            accountId
          ])
        ).rows[0]?.owner_id
      ).toBe(owner.ownerId);
      expect((await ensureTestLocalOwner(ctx.db)).ownerId).toBe(owner.ownerId);
    } finally {
      await ctx.cleanup();
    }
  });
});

describe('data: personal local handoff governance', () => {
  it('allows personal handoffs with a monotone revision, denies enterprise and unknown tenants', async () => {
    const ctx = await openAuthority();
    try {
      const login = await ctx.accounts.localDefault(metadata());
      const manifest = { governance: { policyRevision: 1, source: 'identity' } };
      const input = {
        resourceKind: 'session',
        resourceId: 's1',
        target: { nodeId: 'node-b', epoch: 1 },
        manifest
      };
      const allowed = await ctx.governance.verify({ tenantId: login.tenantId, ...input });
      expect(allowed.allowed).toBe(true);
      expect(allowed.policyRevision).toBeGreaterThanOrEqual(1);

      // An audited identity event moves the revision strictly forward.
      await ctx.db.transaction([
        {
          sql: "INSERT INTO identity_audit_log(tenant_id,actor_user_id,actor_kind,actor_subject_id,action,resource_type,resource_id,payload,created_at) VALUES (?,NULL,'account','','test.event','account','', '{}',?)",
          params: [login.tenantId, '2026-10-17T10:05:00.000Z']
        }
      ]);
      const next = await ctx.governance.verify({ tenantId: login.tenantId, ...input });
      expect(next.allowed).toBe(true);
      expect(next.policyRevision).toBeGreaterThan(allowed.policyRevision);

      const orgTenant = newEntityId();
      await ctx.db.transaction([
        {
          sql: "INSERT INTO identity_tenants(id,name,kind,status,created_at) VALUES (?,'gov-org','organization','active',?)",
          params: [orgTenant, '2026-10-17T10:00:00.000Z']
        }
      ]);
      expect(await ctx.governance.verify({ tenantId: orgTenant, ...input })).toMatchObject({
        allowed: false,
        reason: 'enterprise_authority'
      });
      expect(await ctx.governance.verify({ tenantId: newEntityId(), ...input })).toMatchObject({
        allowed: false,
        reason: 'unknown_tenant',
        policyRevision: 0
      });
    } finally {
      await ctx.cleanup();
    }
  });
});

describe('data: personal local material policy', () => {
  const descriptor = (tenantId: string, createdBy: string, retentionUntil: string) => ({
    tenantId,
    createdBy,
    name: 'report.pdf',
    mediaType: 'application/pdf',
    digest: 'sha256:0123456789abcdef',
    purpose: 'attachment',
    recipients: ['node-b'],
    retentionUntil
  });

  it('allows personal fixed-copy transfers for verified creators only (I08)', async () => {
    const ctx = await openAuthority();
    try {
      const login = await ensureTestLocalOwner(ctx.db);
      const user = (await ctx.db.query('SELECT id FROM identity_users WHERE status=?', ['active']))
        .rows[0];
      if (!user) throw new Error('Expected local owner user');
      const review = await ctx.material.review(
        descriptor(login.tenantId, String(user['id']), '2026-10-18T10:00:00.000Z')
      );
      expect(review).toMatchObject({ allowed: true, disposition: 'fixed-copy' });

      // Unknown creator, past retention, unknown tenant, org tenant: all
      // fail closed — no bytes move under unreadable facts.
      expect(
        await ctx.material.review(
          descriptor(login.tenantId, newEntityId(), '2026-10-18T10:00:00.000Z')
        )
      ).toMatchObject({ allowed: false, reason: 'creator_unresolved' });
      expect(
        await ctx.material.review(
          descriptor(login.tenantId, String(user['id']), '2026-10-17T09:00:00.000Z')
        )
      ).toMatchObject({ allowed: false, reason: 'invalid_retention' });
      expect(
        await ctx.material.review(
          descriptor(newEntityId(), String(user['id']), '2026-10-18T10:00:00.000Z')
        )
      ).toMatchObject({ allowed: false, reason: 'unknown_tenant' });
    } finally {
      await ctx.cleanup();
    }
  });

  it('keeps organization materials at enterprise authority (I08/I16)', async () => {
    const ctx = await openAuthority();
    try {
      const orgTenant = newEntityId();
      const orgUser = newEntityId();
      const orgAccount = newEntityId();
      await ctx.db.transaction([
        {
          sql: "INSERT INTO identity_tenants(id,name,kind,status,created_at) VALUES (?,'mat-org','organization','active',?)",
          params: [orgTenant, '2026-10-17T10:00:00.000Z']
        },
        {
          sql: "INSERT INTO identity_users(id,tenant_id,email,display_name,status,created_at,updated_at) VALUES (?,?,?,?,'active',?,?)",
          params: [
            orgUser,
            orgTenant,
            'member@mat.invalid',
            'member',
            '2026-10-17T10:00:00.000Z',
            '2026-10-17T10:00:00.000Z'
          ]
        },
        {
          sql: "INSERT INTO identity_accounts(id,authentication_mode,status,created_at) VALUES (?,'account','active',?)",
          params: [orgAccount, '2026-10-17T10:00:00.000Z']
        },
        {
          sql: "INSERT INTO identity_account_memberships(id,user_id,account_id,tenant_id,status,created_at) VALUES (?,?,?,?,'linked',?)",
          params: [newEntityId(), orgUser, orgAccount, orgTenant, '2026-10-17T10:00:00.000Z']
        }
      ]);
      // Creator resolves, retention is sane — the deny is the ENTERPRISE
      // policy itself, not an unresolved fact.
      expect(
        await ctx.material.review(descriptor(orgTenant, orgUser, '2026-10-18T10:00:00.000Z'))
      ).toMatchObject({
        allowed: false,
        disposition: 'external-authority',
        reason: 'enterprise_authority'
      });
    } finally {
      await ctx.cleanup();
    }
  });
});

describe('data: personal local account claim proofs', () => {
  it('proves same human only from a live local proof plus a complete attestation (I14)', async () => {
    const ctx = await openAuthority();
    try {
      const login = await ctx.accounts.localDefault(metadata());
      const accountId = login.login.principal.authentication.accountId;
      const proven = await ctx.claimProofs.verifySameHuman({
        localToken: login.login.token,
        remote: {
          accountId: 'cloud-account-1',
          attestedBy: 'cloud-gateway',
          attestation: 'opaque-attestation'
        }
      });
      expect(proven).toMatchObject({
        provenSameHuman: true,
        localAccountId: accountId,
        remoteAccountId: 'cloud-account-1'
      });
      // The evidence trail exists, but the attestation blob itself never
      // persists — only who attested.
      const audit = (
        await ctx.db.query(
          "SELECT payload FROM identity_audit_log WHERE action='account.claim.proof'"
        )
      ).rows[0];
      expect(audit).toBeDefined();
      expect(String(audit?.['payload'])).not.toContain('opaque-attestation');
      expect(String(audit?.['payload'])).toContain('cloud-gateway');

      expect(
        await ctx.claimProofs.verifySameHuman({
          localToken: 'acs_garbage',
          remote: { accountId: 'cloud-account-1', attestedBy: 'cloud-gateway', attestation: 'x' }
        })
      ).toMatchObject({ provenSameHuman: false, reason: 'local_proof_invalid' });
      expect(
        await ctx.claimProofs.verifySameHuman({
          localToken: login.login.token,
          remote: { accountId: '', attestedBy: 'cloud-gateway', attestation: 'x' }
        })
      ).toMatchObject({ provenSameHuman: false, reason: 'remote_attestation_missing' });
    } finally {
      await ctx.cleanup();
    }
  });
});

describe('data: personal local account claim proofs (principal entry)', () => {
  it('proves same human from a route-derived account principal over the same account facts (I07/I14)', async () => {
    const ctx = await openAuthority();
    try {
      const boot = await ctx.accounts.localDefault(metadata());
      const accountId = boot.login.principal.authentication.accountId;
      const proven = await ctx.claimProofs.verifySameHumanForPrincipal({
        tenantId: boot.tenantId,
        principal: { type: 'account', id: accountId },
        remote: {
          accountId: 'cloud-account-9',
          attestedBy: 'cloud-gateway',
          attestation: 'opaque-2'
        }
      });
      expect(proven).toMatchObject({
        provenSameHuman: true,
        localAccountId: accountId,
        remoteAccountId: 'cloud-account-9'
      });
      // Same evidence-trail rule as the token entry: the attester is named,
      // the attestation blob never persists.
      const audit = (
        await ctx.db.query(
          "SELECT payload FROM identity_audit_log WHERE action='account.claim.proof'"
        )
      ).rows[0];
      expect(audit).toBeDefined();
      expect(String(audit?.['payload'])).not.toContain('opaque-2');
      expect(String(audit?.['payload'])).toContain('cloud-gateway');

      // A principal from a tenant the account is not linked into proves
      // nothing — even with the right account id.
      expect(
        await ctx.claimProofs.verifySameHumanForPrincipal({
          tenantId: 'tenant-where-account-is-not-a-member',
          principal: { type: 'account', id: accountId },
          remote: { accountId: 'cloud-account-9', attestedBy: 'cloud-gateway', attestation: 'x' }
        })
      ).toMatchObject({ provenSameHuman: false, reason: 'local_account_not_in_tenant' });
      // Non-account principals never prove same-human (service accounts and
      // devices are not humans; the route must not relay them here).
      expect(
        await ctx.claimProofs.verifySameHumanForPrincipal({
          tenantId: boot.tenantId,
          principal: { type: 'service_account', id: 'svc-1' },
          remote: { accountId: 'cloud-account-9', attestedBy: 'cloud-gateway', attestation: 'x' }
        })
      ).toMatchObject({ provenSameHuman: false, reason: 'principal_kind_unsupported' });
      expect(
        await ctx.claimProofs.verifySameHumanForPrincipal({
          tenantId: boot.tenantId,
          principal: { type: 'account', id: accountId },
          remote: { accountId: 'cloud-account-9', attestedBy: '', attestation: 'x' }
        })
      ).toMatchObject({ provenSameHuman: false, reason: 'remote_attestation_missing' });
    } finally {
      await ctx.cleanup();
    }
  });

  it('denies unknown and non-active local accounts instead of guessing (fail-closed)', async () => {
    const ctx = await openAuthority();
    try {
      const boot = await ctx.accounts.localDefault(metadata());
      const accountId = boot.login.principal.authentication.accountId;
      expect(
        await ctx.claimProofs.verifySameHumanForPrincipal({
          tenantId: boot.tenantId,
          principal: { type: 'account', id: 'acct_never_created' },
          remote: { accountId: 'cloud-account-9', attestedBy: 'cloud-gateway', attestation: 'x' }
        })
      ).toMatchObject({ provenSameHuman: false, reason: 'local_account_unknown' });
      // A disabled account cannot anchor a claim even with a live session
      // having derived the principal — the account authority outranks the
      // route's memory of it.
      await ctx.db.transaction([
        { sql: "UPDATE identity_accounts SET status='disabled' WHERE id=?", params: [accountId] }
      ]);
      expect(
        await ctx.claimProofs.verifySameHumanForPrincipal({
          tenantId: boot.tenantId,
          principal: { type: 'account', id: accountId },
          remote: { accountId: 'cloud-account-9', attestedBy: 'cloud-gateway', attestation: 'x' }
        })
      ).toMatchObject({ provenSameHuman: false, reason: 'local_account_inactive' });
    } finally {
      await ctx.cleanup();
    }
  });
});

describe('data: personal local governance under revocation and forged payloads (I16/I17)', () => {
  it('a revocation committed during a sealed handoff still lands and forces a higher re-verify revision (I16)', async () => {
    const ctx = await openAuthority();
    try {
      const login = await ctx.accounts.localDefault(metadata());
      const input = {
        resourceKind: 'session',
        resourceId: 's1',
        target: { nodeId: 'node-b', epoch: 1 },
        manifest: { governance: { policyRevision: 1, source: 'identity' } }
      };
      const before = await ctx.governance.verify({ tenantId: login.tenantId, ...input });
      expect(before.allowed).toBe(true);

      // The freeze lives in the sync plane, never here: the revocation write
      // goes through the ordinary governance path and commits.
      const transactor = new SqlIdentityTransactor(sqliteEngine(ctx.db));
      const audit = new SqlIdentityAuditWriter();
      const actor = String(
        (
          await ctx.db.query('SELECT owner_user_id FROM identity_accounts WHERE id=?', [
            login.login.principal.authentication.accountId
          ])
        ).rows[0]!['owner_user_id']
      );
      await transactor.within((tx) =>
        audit.record(
          {
            tenantId: login.tenantId,
            actorUserId: actor,
            action: 'role.replace',
            resourceType: 'user',
            resourceId: actor,
            payload: { revoked: ['tenant_admin'] },
            at: '2026-10-17T10:06:00.000Z'
          },
          tx
        )
      );
      // Activation re-verifies against strictly higher authority facts — the
      // sealed manifest's snapshot can never restore the revoked state.
      const after = await ctx.governance.verify({ tenantId: login.tenantId, ...input });
      expect(after.policyRevision).toBeGreaterThan(before.policyRevision);
      expect(after.allowed).toBe(true);
    } finally {
      await ctx.cleanup();
    }
  });

  it('forged manifest and cross-tenant creator claims never elevate identity or authority (I17)', async () => {
    const ctx = await openAuthority();
    try {
      const login = await ctx.accounts.localDefault(metadata());
      const account = login.login.principal.authentication.accountId;
      const owner = String(
        (await ctx.db.query('SELECT owner_user_id FROM identity_accounts WHERE id=?', [account]))
          .rows[0]!['owner_user_id']
      );

      await ensureTestLocalOwner(ctx.db);
      // A manifest CLAIMING revision 999 does not move the authority's
      // verdict: the decision reports the computed count, not the import.
      const forged = await ctx.governance.verify({
        tenantId: login.tenantId,
        resourceKind: 'session',
        resourceId: 's1',
        target: { nodeId: 'node-b', epoch: 1 },
        manifest: { governance: { policyRevision: 999, source: 'imported' } }
      });
      const actual = Number(
        (
          await ctx.db.query('SELECT count(*) AS n FROM identity_audit_log WHERE tenant_id=?', [
            login.tenantId
          ])
        ).rows[0]!['n']
      );
      expect(forged.policyRevision).toBe(actual);
      expect(actual).toBeLessThan(999);

      // Material whose creator names a REAL user of ANOTHER tenant is not a
      // verified creator here — the payload is denied, never quarantined into
      // an allowed disposition.
      const orgTenant = newEntityId();
      const stranger = newEntityId();
      await ctx.db.transaction([
        {
          sql: "INSERT INTO identity_tenants(id,name,kind,status,created_at) VALUES (?,'forged-org','organization','active','2026-10-17T10:00:00.000Z')",
          params: [orgTenant]
        },
        {
          sql: "INSERT INTO identity_users(id,tenant_id,email,display_name,status,password_hash,password_change_required,created_at,updated_at) VALUES (?,?,?,?,?,'unusable:account',0,?,?)",
          params: [
            stranger,
            orgTenant,
            `${stranger}@accounts.invalid`,
            stranger,
            'active',
            '2026-10-17T10:00:00.000Z',
            '2026-10-17T10:00:00.000Z'
          ]
        }
      ]);
      const review = await ctx.material.review({
        tenantId: login.tenantId,
        createdBy: stranger,
        name: 'forged-creator.bin',
        mediaType: 'application/octet-stream',
        digest: 'sha256:abc',
        purpose: 'sync-import',
        recipients: [],
        retentionUntil: '2030-01-01T00:00:00.000Z'
      });
      expect(review).toMatchObject({ allowed: false, disposition: 'external-authority' });
      expect(review.reason).toBe('creator_unresolved');
      // The owner's own material stays movable — denial is per-fact, not a
      // tenant-wide quarantine.
      const legitimate = await ctx.material.review({
        tenantId: login.tenantId,
        createdBy: owner,
        name: 'own.bin',
        mediaType: 'application/octet-stream',
        digest: 'sha256:def',
        purpose: 'sync-import',
        recipients: [],
        retentionUntil: '2030-01-01T00:00:00.000Z'
      });
      expect(legitimate).toMatchObject({ allowed: true, disposition: 'fixed-copy' });
    } finally {
      await ctx.cleanup();
    }
  });
});
