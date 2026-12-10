import { dropTestSchema } from './helpers/bounded-test-database.js';
import { createHash, randomBytes } from 'node:crypto';
import { existsSync } from 'node:fs';
import { resolve } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { loadConfig } from '@keeco/config';
import { createPool, migrate, postgresEngine } from '@keeco/storage';
import {
  ACCOUNT_CLAIM_MATERIAL_TTL_MS,
  AccountClaimMaterialError,
  SqlAccountClaimMaterialStore
} from '@keeco/identity';

type Pool = ReturnType<typeof createPool>;

/**
 * Cloud half of the T1 claim material (matrix R45, owner A02; ruling
 * `a01-ruling-a02-g4-g5.md` §一.1 + §二.2). The DDL is A01's migration
 * `0281_account_claim_materials.sql`; this suite asserts the adapter frozen
 * on top of it:
 *
 * - the plaintext token exists once (issue response) and only its SHA-256
 *   reaches the row — never the presented device secret, never a log line;
 * - consume order is exists → unexpired → account binding → token possession
 *   → atomic `consumed_at` stamp;
 * - a repeat by the SAME account and SAME device before expiry is an
 *   idempotent replay (crash-window retry), a different device/account is a
 *   typed refusal, a wrong token names no material (no distinguishing
 *   oracle), expiry has its own code so the client re-issues.
 *
 * PG-backed, sources only — never executed during development; runs in A05's
 * isolated verification against a throwaway schema (the shared `keeco` schema
 * is never touched). Skips silently without `.local/test-database.yaml`.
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
  const schema = `identity_claim_material_${randomBytes(8).toString('hex')}`;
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

/** `identity_accounts` only accepts canonical lowercase UUID v7 on INSERT. */
const ACCOUNT = (n: number): string => `0199a0f0-0000-7000-8000-${String(n).padStart(12, '0')}`;

async function seedAccount(pool: Pool, accountId: string): Promise<void> {
  await pool.query(`INSERT INTO identity_accounts (id, status) VALUES ($1, 'active')`, [accountId]);
}

const sha256 = (value: string): string => createHash('sha256').update(value).digest('hex');

describePg('data: cloud account-claim material (T1 issue/consume)', () => {
  it('issues a plaintext token once and stores only its SHA-256 with the 10-minute TTL', async () => {
    const { pool } = await world();
    await seedAccount(pool, ACCOUNT(1));
    const issuedAt = new Date('2026-10-18T10:00:00.000Z');
    const store = new SqlAccountClaimMaterialStore(
      postgresEngine(pool, { detached: true }),
      () => issuedAt
    );
    const material = await store.issue({
      accountId: ACCOUNT(1),
      tenantId: 'tenant-claim-material',
      attestation: 'att-cloud'
    });
    // The response carries the secret; the row must not.
    expect(material.token).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(material.expiresAt).toBe(
      new Date(issuedAt.getTime() + ACCOUNT_CLAIM_MATERIAL_TTL_MS).toISOString()
    );
    expect(ACCOUNT_CLAIM_MATERIAL_TTL_MS).toBe(600_000);
    const row = (
      await pool.query(
        `SELECT id, account_id, tenant_id, token_hash, attestation, device_id,
                issued_at, expires_at, consumed_at, consumed_by_device_id
           FROM identity_account_claim_materials WHERE id=$1`,
        [material.materialId]
      )
    ).rows[0];
    expect(row).toBeDefined();
    expect(String(row?.['token_hash'])).toBe(sha256(material.token));
    expect(String(row?.['token_hash'])).not.toBe(material.token);
    expect(String(row?.['account_id'])).toBe(ACCOUNT(1));
    expect(String(row?.['tenant_id'])).toBe('tenant-claim-material');
    expect(String(row?.['attestation'])).toBe('att-cloud');
    expect(row?.['device_id']).toBeNull();
    expect(row?.['consumed_at']).toBeNull();
  });

  it('consumes once, stamps the device, and replays idempotently for the same account and device', async () => {
    const { pool } = await world();
    await seedAccount(pool, ACCOUNT(1));
    const store = new SqlAccountClaimMaterialStore(postgresEngine(pool, { detached: true }));
    const material = await store.issue({
      accountId: ACCOUNT(1),
      tenantId: 'tenant-claim-material',
      attestation: 'att-cloud'
    });
    const device = '0199a0f0-0000-7000-8000-00000000d001';
    const first = await store.consume({
      materialId: material.materialId,
      accountId: ACCOUNT(1),
      deviceId: device,
      token: material.token
    });
    expect(first).toEqual({
      kind: 'consumed',
      material: {
        materialId: material.materialId,
        accountId: ACCOUNT(1),
        tenantId: 'tenant-claim-material',
        attestation: 'att-cloud',
        issuedAt: material.issuedAt,
        expiresAt: material.expiresAt
      }
    });
    // The consumed facts never re-expose the plaintext.
    expect(JSON.stringify(first)).not.toContain(material.token);
    // Crash-window retry: same account + same device + unexpired ⇒ replay.
    const replay = await store.consume({
      materialId: material.materialId,
      accountId: ACCOUNT(1),
      deviceId: device,
      token: material.token
    });
    expect(replay.kind).toBe('replayed');
    // A different device holding a real token cannot take it over.
    expect(
      await store.consume({
        materialId: material.materialId,
        accountId: ACCOUNT(1),
        deviceId: '0199a0f0-0000-7000-8000-00000000d002',
        token: material.token
      })
    ).toEqual({ kind: 'refused', reason: 'claim_material_invalid' });
    const row = (
      await pool.query(
        `SELECT consumed_by_device_id FROM identity_account_claim_materials WHERE id=$1`,
        [material.materialId]
      )
    ).rows[0];
    expect(String(row?.['consumed_by_device_id'])).toBe(device);
  });

  it('refuses an expired material with its own code and never stamps it', async () => {
    const { pool } = await world();
    await seedAccount(pool, ACCOUNT(1));
    const issuedAt = new Date('2026-10-18T10:00:00.000Z');
    const material = await new SqlAccountClaimMaterialStore(
      postgresEngine(pool, { detached: true }),
      () => issuedAt
    ).issue({
      accountId: ACCOUNT(1),
      tenantId: 'tenant-claim-material',
      attestation: 'att-cloud'
    });
    // One millisecond past the recorded expiry: the column is authoritative.
    const late = new SqlAccountClaimMaterialStore(
      postgresEngine(pool, { detached: true }),
      () => new Date(issuedAt.getTime() + ACCOUNT_CLAIM_MATERIAL_TTL_MS + 1)
    );
    expect(
      await late.consume({
        materialId: material.materialId,
        accountId: ACCOUNT(1),
        deviceId: '0199a0f0-0000-7000-8000-00000000d001',
        token: material.token
      })
    ).toEqual({ kind: 'refused', reason: 'claim_material_expired' });
    const row = (
      await pool.query(`SELECT consumed_at FROM identity_account_claim_materials WHERE id=$1`, [
        material.materialId
      ])
    ).rows[0];
    expect(row?.['consumed_at']).toBeNull();
  });

  it('is invalid for a cross-account consume regardless of token possession', async () => {
    const { pool } = await world();
    await seedAccount(pool, ACCOUNT(1));
    await seedAccount(pool, ACCOUNT(2));
    const store = new SqlAccountClaimMaterialStore(postgresEngine(pool, { detached: true }));
    const material = await store.issue({
      accountId: ACCOUNT(1),
      tenantId: 'tenant-claim-material',
      attestation: 'att-cloud'
    });
    expect(
      await store.consume({
        materialId: material.materialId,
        accountId: ACCOUNT(2),
        deviceId: '0199a0f0-0000-7000-8000-00000000d001',
        token: material.token
      })
    ).toEqual({ kind: 'refused', reason: 'claim_material_invalid' });
    // Nothing was consumed by the refusal.
    const row = (
      await pool.query(`SELECT consumed_at FROM identity_account_claim_materials WHERE id=$1`, [
        material.materialId
      ])
    ).rows[0];
    expect(row?.['consumed_at']).toBeNull();
  });

  it('names no material for unknown ids or wrong tokens (no distinguishing oracle)', async () => {
    const { pool } = await world();
    await seedAccount(pool, ACCOUNT(1));
    const store = new SqlAccountClaimMaterialStore(postgresEngine(pool, { detached: true }));
    const material = await store.issue({
      accountId: ACCOUNT(1),
      tenantId: 'tenant-claim-material',
      attestation: 'att-cloud'
    });
    const wrongToken = randomBytes(32).toString('base64url');
    expect(
      await store.consume({
        materialId: material.materialId,
        accountId: ACCOUNT(1),
        deviceId: '0199a0f0-0000-7000-8000-00000000d001',
        token: wrongToken
      })
    ).toEqual({ kind: 'refused', reason: 'claim_material_unknown' });
    expect(
      await store.consume({
        materialId: '0199a0f0-0000-7000-8000-00000000ffff',
        accountId: ACCOUNT(1),
        deviceId: '0199a0f0-0000-7000-8000-00000000d001',
        token: material.token
      })
    ).toEqual({ kind: 'refused', reason: 'claim_material_unknown' });
  });

  it('refuses incomplete issuance and consume input as typed validation errors', async () => {
    const { pool } = await world();
    await seedAccount(pool, ACCOUNT(1));
    const store = new SqlAccountClaimMaterialStore(postgresEngine(pool, { detached: true }));
    await expect(
      store.issue({ accountId: '', tenantId: 'tenant-claim-material', attestation: 'att' })
    ).rejects.toBeInstanceOf(AccountClaimMaterialError);
    await expect(
      store.issue({ accountId: ACCOUNT(1), tenantId: '', attestation: 'att' })
    ).rejects.toBeInstanceOf(AccountClaimMaterialError);
    await expect(
      store.consume({
        materialId: '',
        accountId: ACCOUNT(1),
        deviceId: '0199a0f0-0000-7000-8000-00000000d001',
        token: 'x'
      })
    ).rejects.toBeInstanceOf(AccountClaimMaterialError);
  });
});
