import { mkdtemp, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { SqliteDatabase, sqliteEngine } from '@keeco/storage';
import { SqlClaimPreferencePort } from '../packages/model-gateway/src/catalog/account-preferences.js';

// The columns of migrations/0254_account_model_preferences.sql, without the identity FK.
const PREFERENCES_DDL = `CREATE TABLE account_model_preferences (
  account_id TEXT PRIMARY KEY,
  default_model_id TEXT NOT NULL,
  default_model_name TEXT,
  updated_at TEXT NOT NULL,
  migration_source TEXT
)`;

let dir: string;
let db: SqliteDatabase;
let port: SqlClaimPreferencePort;

beforeAll(async () => {
  dir = await mkdtemp(join(tmpdir(), 'keeco-claim-prefs-'));
  db = await SqliteDatabase.open(join(dir, 'claim.db'));
  await db.query(PREFERENCES_DDL);
  port = new SqlClaimPreferencePort(sqliteEngine(db));
});

afterAll(async () => {
  await db.close();
  await rm(dir, { recursive: true, force: true });
});

const seed = (accountId: string, modelId: string, name: string | null): Promise<unknown> =>
  db.query(
    `INSERT INTO account_model_preferences
       (account_id,default_model_id,default_model_name,updated_at)
     VALUES(?,?,?,?)`,
    [accountId, modelId, name, '2026-10-17T00:00:00.000Z']
  );

describe('SqlClaimPreferencePort', () => {
  it('reads the account-keyed row and reports an absent preference as null', async () => {
    expect(await port.read('account-missing')).toBeNull();
    await seed('account-read', 'model-a', 'Model A');
    expect(await port.read('account-read')).toEqual({
      defaultModelId: 'model-a',
      defaultModelName: 'Model A'
    });
  });

  it('moves only when the target has no row, then deletes the source', async () => {
    await seed('claim-from', 'model-b', 'Model B');
    expect(await port.move('claim-from', 'claim-to')).toBe(true);
    expect(await port.read('claim-from')).toBeNull();
    expect(await port.read('claim-to')).toEqual({
      defaultModelId: 'model-b',
      defaultModelName: 'Model B'
    });
    // Replaying the claim finds the target occupied and the source gone.
    expect(await port.move('claim-from', 'claim-to')).toBe(false);
    // The move preserves the original edit time instead of stamping the claim.
    const row = await db.query(
      `SELECT updated_at FROM account_model_preferences WHERE account_id=?`,
      ['claim-to']
    );
    expect(row.rows[0]?.['updated_at']).toBe('2026-10-17T00:00:00.000Z');
  });

  it('keeps the target authoritative and leaves the source as evidence', async () => {
    await seed('both-from', 'model-from', 'From');
    await seed('both-to', 'model-to', 'To');
    expect(await port.move('both-from', 'both-to')).toBe(false);
    expect(await port.read('both-from')).toEqual({
      defaultModelId: 'model-from',
      defaultModelName: 'From'
    });
    expect(await port.read('both-to')).toEqual({
      defaultModelId: 'model-to',
      defaultModelName: 'To'
    });
  });

  it('does nothing when the source is absent or the accounts are the same', async () => {
    expect(await port.move('claim-absent', 'claim-target')).toBe(false);
    await seed('same-from', 'model-same', null);
    expect(await port.move('same-from', 'same-from')).toBe(false);
    expect(await port.read('same-from')).toEqual({
      defaultModelId: 'model-same',
      defaultModelName: null
    });
  });
});
