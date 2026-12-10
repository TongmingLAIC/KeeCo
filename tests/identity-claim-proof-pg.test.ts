import { dropTestSchema } from './helpers/bounded-test-database.js';
import { randomBytes } from 'node:crypto';
import { existsSync } from 'node:fs';
import { resolve } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { loadConfig } from '@keeco/config';
import { createPool, migrate, postgresEngine } from '@keeco/storage';
import { AccountClaimProofs } from '@keeco/identity';

type Pool = ReturnType<typeof createPool>;

/**
 * Cloud twin of the SQLite claim-proof face: the
 * plan route must derive the principal from the authenticated session and
 * call this authority instead of trusting a body-carried `provenSameHuman`
 * boolean. PG-backed, sources only — never executed during development;
 * runs in A05's isolated verification against a throwaway schema (the shared
 * `keeco` schema is never touched). Skips silently without
 * `.local/test-database.yaml`, like every *.pg.test.ts in this repo.
 */
const configPath = resolve('.local/test-database.yaml');
const describePg = existsSync(configPath) ? describe : describe.skip;
const cleanup: (() => Promise<unknown>)[] = [];
afterEach(async () => {
  for (const close of cleanup.splice(0).reverse()) await close();
});

async function world(): Promise<{ pool: Pool; schema: string }> {
  const config = await loadConfig(configPath);
  if (!config.database) throw new Error('Missing test database');
  const schema = `identity_claim_proof_${randomBytes(8).toString('hex')}`;
  const pool = createPool({ ...config.database, schema }, () => {});
  cleanup.push(async () => {
    try {
      await dropTestSchema(pool, schema);
    } finally {
      await pool.end();
    }
  });
  await migrate(pool, resolve('migrations'), schema);
  return { pool, schema };
}

async function seedTenant(pool: Pool, tenantId: string): Promise<void> {
  await pool.query(
    `INSERT INTO identity_tenants (id, name, kind, status) VALUES ($1, 'claim-proof-test', 'personal', 'active')`,
    [tenantId]
  );
}

async function seedUser(pool: Pool, userId: string, tenantId: string): Promise<void> {
  await pool.query(
    `INSERT INTO identity_users
       (id, tenant_id, email, display_name, status, roles, password_hash,
        created_at, updated_at)
     VALUES ($1, $2, $3, 'seed', 'active', '[]'::jsonb, '', now(), now())`,
    [userId, tenantId, `${userId}@claim-proof.test`]
  );
}

async function seedAccount(
  pool: Pool,
  accountId: string,
  status: 'active' | 'disabled' = 'active'
): Promise<void> {
  await pool.query(`INSERT INTO identity_accounts (id, status) VALUES ($1, $2)`, [
    accountId,
    status
  ]);
}

async function seedMembership(
  pool: Pool,
  userId: string,
  accountId: string,
  tenantId: string,
  status: 'linked' | 'left' = 'linked'
): Promise<void> {
  // `0079` enforces the biconditional (status='left') = (left_at IS NOT NULL):
  // a left membership without its departure timestamp is refused by the
  // database itself, so the fixture must carry the fact it is modelling
  // (T′ C5). The shape decision stays the product's: the fixture never
  // relaxes the constraint or the assertion.
  await pool.query(
    `INSERT INTO identity_account_memberships (user_id, account_id, tenant_id, status, left_at)
     VALUES ($1, $2, $3, $4, CASE WHEN $4 = 'left' THEN now() ELSE NULL END)`,
    [userId, accountId, tenantId, status]
  );
}

const REMOTE = { accountId: 'cloud-account-7', attestedBy: 'cloud-gateway', attestation: 'opaque' };

/**
 * `identity_accounts` only accepts canonical lowercase UUID v7 on INSERT
 * (trigger from 0253, which deliberately exempts only legacy rows already
 * stored) — a short-form seed id is refused by the database, not by the
 * proof authority this suite exercises.
 */
const ACCOUNT = (n: number): string => `0199a0f0-0000-7000-8000-${String(n).padStart(12, '0')}`;

describePg('data: identity claim proof principal entry on the PG authority', () => {
  it('proves same human for an active linked account and writes the audit row without the blob', async () => {
    const { pool } = await world();
    const tenantId = 't1';
    const userId = 'u1';
    const accountId = ACCOUNT(1);
    await seedTenant(pool, tenantId);
    await seedUser(pool, userId, tenantId);
    await seedAccount(pool, accountId);
    await seedMembership(pool, userId, accountId, tenantId);
    const proofs = new AccountClaimProofs(postgresEngine(pool, { detached: true }));
    const verdict = await proofs.verifySameHumanForPrincipal({
      tenantId,
      principal: { type: 'account', id: accountId },
      remote: REMOTE
    });
    expect(verdict).toMatchObject({
      provenSameHuman: true,
      localAccountId: accountId,
      remoteAccountId: 'cloud-account-7'
    });
    const audit = (
      await pool.query(
        `SELECT actor_kind, actor_subject_id, resource_id, payload FROM identity_audit_log
         WHERE action='account.claim.proof'`
      )
    ).rows[0];
    expect(audit).toBeDefined();
    expect(String(audit?.['actor_kind'])).toBe('account');
    expect(String(audit?.['actor_subject_id'])).toBe(accountId);
    expect(String(audit?.['resource_id'])).toBe('cloud-account-7');
    // `payload` is a jsonb column: node-postgres hands back the PARSED value,
    // so serializing is what makes the witness text addressable (String(obj)
    // is '[object Object]' — the T′ C5 fixture signature). The product shape
    // itself is asserted unchanged: attestedBy only, never the blob.
    expect(JSON.stringify(audit?.['payload'])).toContain('cloud-gateway');
    expect(JSON.stringify(audit?.['payload'])).not.toContain('opaque');
  });

  it('denies principals whose account facts do not hold up — unknown, disabled, unlinked, foreign tenant', async () => {
    const { pool } = await world();
    const proofs = new AccountClaimProofs(postgresEngine(pool, { detached: true }));
    const tenantId = 't2';
    const otherTenant = 't2-other';
    await seedTenant(pool, tenantId);
    await seedTenant(pool, otherTenant);
    // One user per membership row: user_id is the primary key on the PG
    // memberships table, so each seed binds its own user.
    await seedUser(pool, 'u2', tenantId);
    await seedAccount(pool, ACCOUNT(2));
    await seedMembership(pool, 'u2', ACCOUNT(2), tenantId);
    await seedUser(pool, 'u2b', tenantId);
    await seedAccount(pool, ACCOUNT(3), 'disabled');
    await seedMembership(pool, 'u2b', ACCOUNT(3), tenantId);

    expect(
      await proofs.verifySameHumanForPrincipal({
        tenantId,
        principal: { type: 'account', id: 'acct_never_created' },
        remote: REMOTE
      })
    ).toMatchObject({ provenSameHuman: false, reason: 'local_account_unknown' });

    expect(
      await proofs.verifySameHumanForPrincipal({
        tenantId,
        principal: { type: 'account', id: ACCOUNT(3) },
        remote: REMOTE
      })
    ).toMatchObject({ provenSameHuman: false, reason: 'local_account_inactive' });

    // Right account, wrong tenant: membership is the binding, not the id.
    expect(
      await proofs.verifySameHumanForPrincipal({
        tenantId: otherTenant,
        principal: { type: 'account', id: ACCOUNT(2) },
        remote: REMOTE
      })
    ).toMatchObject({ provenSameHuman: false, reason: 'local_account_not_in_tenant' });

    // A left membership is not a live binding.
    await seedUser(pool, 'u2c', tenantId);
    await seedAccount(pool, ACCOUNT(4));
    await seedMembership(pool, 'u2c', ACCOUNT(4), tenantId, 'left');
    expect(
      await proofs.verifySameHumanForPrincipal({
        tenantId,
        principal: { type: 'account', id: ACCOUNT(4) },
        remote: REMOTE
      })
    ).toMatchObject({ provenSameHuman: false, reason: 'local_account_not_in_tenant' });
  });

  it('never proves for non-account principals or incomplete attestations (fail-closed)', async () => {
    const { pool } = await world();
    const tenantId = 't3';
    await seedTenant(pool, tenantId);
    await seedUser(pool, 'u3', tenantId);
    await seedAccount(pool, ACCOUNT(5));
    await seedMembership(pool, 'u3', ACCOUNT(5), tenantId);
    const proofs = new AccountClaimProofs(postgresEngine(pool, { detached: true }));

    expect(
      await proofs.verifySameHumanForPrincipal({
        tenantId,
        principal: { type: 'service_account', id: 'svc-1' },
        remote: REMOTE
      })
    ).toMatchObject({ provenSameHuman: false, reason: 'principal_kind_unsupported' });
    expect(
      await proofs.verifySameHumanForPrincipal({
        tenantId,
        principal: { type: 'device', id: 'dev-1' },
        remote: REMOTE
      })
    ).toMatchObject({ provenSameHuman: false, reason: 'principal_kind_unsupported' });
    expect(
      await proofs.verifySameHumanForPrincipal({
        tenantId,
        principal: { type: 'account', id: ACCOUNT(5) },
        remote: { accountId: 'cloud-account-7', attestedBy: '', attestation: 'x' }
      })
    ).toMatchObject({ provenSameHuman: false, reason: 'remote_attestation_missing' });
    expect(
      await proofs.verifySameHumanForPrincipal({
        tenantId,
        principal: { type: 'account', id: ACCOUNT(5) },
        remote: { accountId: '', attestedBy: 'cloud-gateway', attestation: 'x' }
      })
    ).toMatchObject({ provenSameHuman: false, reason: 'remote_attestation_missing' });
    // Denials write no audit rows — nothing was proven.
    const count = (
      await pool.query(
        `SELECT count(*)::int AS n FROM identity_audit_log WHERE action='account.claim.proof'`
      )
    ).rows[0]?.['n'];
    expect(Number(count)).toBe(0);
  });
});
