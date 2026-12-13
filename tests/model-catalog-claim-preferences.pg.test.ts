import { existsSync } from 'node:fs';
import { randomBytes } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { Pool } from 'pg';
import { loadConfig } from '@keeco/config';
import { createPool, postgresEngine } from '@keeco/storage';
import { SqlClaimPreferencePort } from '../packages/model-gateway/src/catalog/account-preferences.js';

/**
 * Account-claim preference port, cloud parity (source only; executed by A05 in
 * the isolated gate). Runs in a throwaway schema and creates the 0254 table
 * without its identity FK (the throwaway schema does not carry identity
 * tables); every statement the port issues is keyed by account id only, so the
 * FK is not part of what this port exercises. Skipped unless
 * `.local/test-database.yaml` exists.
 */

const suite = existsSync('.local/test-database.yaml') ? describe : describe.skip;

// Mirrors migrations/0254_account_model_preferences.sql (minus the identity FK).
const PREFERENCES_DDL = `
CREATE TABLE account_model_preferences (
  account_id text PRIMARY KEY,
  default_model_id text NOT NULL,
  default_model_name text,
  updated_at timestamptz NOT NULL DEFAULT now(),
  migration_source text
);
`;

let schema: string | undefined;
let admin: Pool | undefined;
let pool: Pool | undefined;

const db = (): Pool => {
  if (!pool) throw new Error('PG test pool is not open');
  return pool;
};

beforeAll(async () => {
  const config = await loadConfig('.local/test-database.yaml');
  if (!config.database) throw new Error('Independent TEST database required');
  const name = `claim_prefs_${randomBytes(6).toString('hex')}`;
  schema = name;
  admin = createPool({ ...config.database, maxConnections: 2 }, () => {});
  const client = await admin.connect();
  try {
    await client.query(`CREATE SCHEMA "${name}"`);
    await client.query(`SET search_path TO "${name}"`);
    await client.query(PREFERENCES_DDL);
  } finally {
    client.release();
  }
  pool = createPool({ ...config.database, schema: name, maxConnections: 3 }, () => {});
});

afterAll(async () => {
  await pool?.end().catch(() => undefined);
  await admin?.query(`DROP SCHEMA IF EXISTS "${schema}" CASCADE`).catch(() => undefined);
  await admin?.end().catch(() => undefined);
});

suite('PG claim preferences (isolated TEST)', () => {
  const seed = (accountId: string, modelId: string, name: string | null): Promise<unknown> =>
    db().query(
      `INSERT INTO account_model_preferences
         (account_id,default_model_id,default_model_name,updated_at)
       VALUES($1,$2,$3,'2026-10-17T00:00:00.000Z')`,
      [accountId, modelId, name]
    );

  it('reads the account-keyed row and reports an absent preference as null', async () => {
    const port = new SqlClaimPreferencePort(postgresEngine(db(), { detached: true }));
    expect(await port.read('account-missing')).toBeNull();
    await seed('account-read', 'model-a', 'Model A');
    expect(await port.read('account-read')).toEqual({
      defaultModelId: 'model-a',
      defaultModelName: 'Model A'
    });
  });

  it('moves only when the target has no row, then deletes the source', async () => {
    const port = new SqlClaimPreferencePort(postgresEngine(db(), { detached: true }));
    await seed('claim-from', 'model-b', 'Model B');
    expect(await port.move('claim-from', 'claim-to')).toBe(true);
    expect(await port.read('claim-from')).toBeNull();
    expect(await port.read('claim-to')).toEqual({
      defaultModelId: 'model-b',
      defaultModelName: 'Model B'
    });
    const row = await db().query(
      `SELECT updated_at FROM account_model_preferences WHERE account_id='claim-to'`
    );
    expect((row.rows[0]!.updated_at as Date).toISOString()).toBe('2026-10-17T00:00:00.000Z');
    expect(await port.move('claim-from', 'claim-to')).toBe(false);
  });

  it('keeps the target authoritative and leaves the source as evidence', async () => {
    const port = new SqlClaimPreferencePort(postgresEngine(db(), { detached: true }));
    await seed('both-from', 'model-from', 'From');
    await seed('both-to', 'model-to', 'To');
    expect(await port.move('both-from', 'both-to')).toBe(false);
    expect((await port.read('both-from'))?.defaultModelId).toBe('model-from');
    expect((await port.read('both-to'))?.defaultModelId).toBe('model-to');
  });

  it('lets exactly one of two concurrent claims win the target', async () => {
    const port = new SqlClaimPreferencePort(postgresEngine(db(), { detached: true }));
    await seed('race-a', 'model-race-a', 'A');
    await seed('race-b', 'model-race-b', 'B');
    const [first, second] = await Promise.all([
      port.move('race-a', 'race-target'),
      port.move('race-b', 'race-target')
    ]);
    expect([first, second].filter(Boolean)).toHaveLength(1);
    expect(await port.read('race-target')).not.toBeNull();
  });
});
