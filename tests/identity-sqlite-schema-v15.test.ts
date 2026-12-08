import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, expect, it } from 'vitest';
import { SqliteDatabase } from '@keeco/storage';
import { applyDomainMigrations } from '@keeco/storage/driver';
import {
  applyIdentitySqliteMigrations,
  identitySqliteSchema,
  identitySqliteSchemaV2,
  identitySqliteSchemaV3,
  identitySqliteSchemaV4,
  identitySqliteSchemaV5,
  identitySqliteSchemaV6,
  identitySqliteSchemaV7,
  identitySqliteSchemaV8,
  identitySqliteSchemaV9,
  identitySqliteSchemaV10,
  identitySqliteSchemaV11,
  identitySqliteSchemaV12,
  identitySqliteSchemaV13,
  identitySqliteSchemaV14
} from '../packages/identity/src/sqlite-schema.js';

const roots: string[] = [];
afterEach(async () => {
  for (const root of roots.splice(0)) await rm(root, { recursive: true, force: true });
});

const membership = (db: SqliteDatabase, id: string) =>
  db
    .query(
      'SELECT linked_at, linked_at_epoch, left_at, status FROM identity_account_memberships WHERE id=?',
      [id]
    )
    .then((result) => result.rows[0]);

it('backfills and maintains the membership link instant as PostgreSQL epoch text', async () => {
  const root = await mkdtemp(join(tmpdir(), 'keeco-identity-v15-'));
  roots.push(root);
  const path = join(root, 'identity.sqlite');
  let db = await SqliteDatabase.open(path);
  try {
    const steps = [
      identitySqliteSchema(),
      identitySqliteSchemaV2(),
      identitySqliteSchemaV3(),
      identitySqliteSchemaV4(),
      identitySqliteSchemaV5(),
      identitySqliteSchemaV6(),
      identitySqliteSchemaV7(),
      identitySqliteSchemaV8(),
      identitySqliteSchemaV9(),
      identitySqliteSchemaV10(),
      identitySqliteSchemaV11(),
      identitySqliteSchemaV12(),
      identitySqliteSchemaV13(),
      identitySqliteSchemaV14()
    ];
    await applyDomainMigrations(
      db,
      'identity',
      steps.map((statements, index) => ({
        version: index + 1,
        statements,
        ...(index === 13 ? { rebuild: true } : {})
      })) as never
    );
    const at = '2026-01-01T00:00:01.234Z';
    for (const statement of [
      `INSERT INTO identity_tenants(id,name,created_at) VALUES('t1','T1','${at}')`,
      `INSERT INTO identity_users(id,tenant_id,email,display_name,created_at,updated_at)
       VALUES('u1','t1','u1@example.com','U1','${at}','${at}'),('u2','t1','u2@example.com','U2','${at}','${at}'),
             ('u3','t1','u3@example.com','U3','${at}','${at}')`,
      `INSERT INTO identity_accounts(id,created_at) VALUES('a1','${at}'),('a2','${at}'),('a3','${at}')`,
      `INSERT INTO identity_account_memberships(id,user_id,account_id,tenant_id,status,created_at)
       VALUES('m1','u1','a1','t1','linked','${at}'),('m2','u2','a2','t1','left','${at}')`
    ])
      await db.query(statement);

    await applyIdentitySqliteMigrations(db);
    expect(await membership(db, 'm1')).toEqual({
      linked_at: at,
      linked_at_epoch: '1767225601.234000',
      left_at: null,
      status: 'linked'
    });
    expect((await membership(db, 'm2'))?.['left_at']).toEqual(expect.any(String));

    await db.query(
      `INSERT INTO identity_account_memberships(id,user_id,account_id,tenant_id,created_at)
       VALUES('m3','u3','a3','t1','2026-02-03T04:05:06.007Z')`
    );
    expect(await membership(db, 'm3')).toMatchObject({
      linked_at: '2026-02-03T04:05:06.007Z',
      linked_at_epoch: '1770091506.007000'
    });
    await db.query("UPDATE identity_account_memberships SET linked_at_epoch='0' WHERE id='m3'");
    expect((await membership(db, 'm3'))?.['linked_at_epoch']).toBe('1770091506.007000');
    await db.query(
      "UPDATE identity_account_memberships SET linked_at='2026-02-03T04:05:07.000Z' WHERE id='m3'"
    );
    expect((await membership(db, 'm3'))?.['linked_at_epoch']).toBe('1770091507.000000');
    await db.query("UPDATE identity_account_memberships SET status='left' WHERE id='m3'");
    expect((await membership(db, 'm3'))?.['left_at']).toEqual(expect.any(String));
    await db.query("UPDATE identity_account_memberships SET status='linked' WHERE id='m3'");
    expect((await membership(db, 'm3'))?.['left_at']).toBeNull();

    await db.close();
    db = await SqliteDatabase.open(path);
    await applyIdentitySqliteMigrations(db);
    expect((await membership(db, 'm1'))?.['linked_at_epoch']).toBe('1767225601.234000');
  } finally {
    await db.close();
  }
});
