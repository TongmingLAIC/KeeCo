import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, expect, it } from 'vitest';
import { SqliteDatabase } from '@keeco/storage';
import { sqliteEngine } from '@keeco/storage/driver';
import { SqlServiceAccountStore } from '@keeco/identity';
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
  identitySqliteSchemaV13
} from '../packages/identity/src/sqlite-schema.js';

const UUID_V7 = /^[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const roots: string[] = [];

afterEach(async () => {
  for (const root of roots.splice(0)) await rm(root, { recursive: true, force: true });
});

async function legacyDatabase(): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), 'keeco-identity-v14-'));
  roots.push(root);
  const path = join(root, 'identity.sqlite');
  const db = await SqliteDatabase.open(path);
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
      identitySqliteSchemaV13()
    ];
    for (const [index, statements] of steps.entries())
      await db.migrate('identity', index + 1, statements);
    const at = '2026-01-01T00:00:00.000Z';
    for (const statement of [
      `INSERT INTO identity_tenants(id,name,created_at) VALUES('t1','T1','${at}')`,
      `INSERT INTO identity_users(id,tenant_id,email,display_name,created_at,updated_at)
       VALUES('owner','t1','owner@example.com','Owner','${at}','${at}')`,
      `INSERT INTO identity_tenant_roles(id,tenant_id,name,permission_template,created_at)
       VALUES('role-1','t1','Custom','member','${at}')`,
      `INSERT INTO identity_tenant_role_assignments(id,tenant_id,user_id,role_id,created_at)
       VALUES('assignment-1','t1','owner','role-1','${at}')`,
      `INSERT INTO identity_service_accounts(id,tenant_id,owner_user_id,name,scopes,endpoint_scope,
         model_scope,workspace_scope,ip_allowlist,revision,created_at,updated_at)
       VALUES('sa-1','t1','owner','Bot','["model.invoke"]','["ep-1"]','["m-1"]','["w-1"]',
         '["10.0.0.1"]',3,'${at}','${at}')`,
      `INSERT INTO identity_audit_log(tenant_id,actor_user_id,action,resource_type,resource_id,created_at)
       VALUES('t1','owner','second','user','owner','2026-01-02T00:00:00.000Z')`,
      `INSERT INTO identity_audit_log(tenant_id,actor_user_id,action,resource_type,resource_id,created_at)
       VALUES('t1','owner','first','user','owner','2026-01-01T00:00:00.000Z')`,
      `INSERT INTO identity_audit_log(tenant_id,actor_user_id,action,resource_type,resource_id,created_at)
       VALUES('t1','owner','third','user','owner','2026-01-02T00:00:00.000Z')`
    ])
      await db.query(statement);
  } finally {
    await db.close();
  }
  return path;
}

it('keeps legacy audit, tenant-role and service-account rows and reopens cleanly', async () => {
  const path = await legacyDatabase();
  for (const _open of ['upgrade', 'reopen']) {
    const db = await SqliteDatabase.open(path);
    try {
      await applyIdentitySqliteMigrations(db);
      const audit = (
        await db.query(
          "SELECT id, action, actor_kind FROM identity_audit_log WHERE tenant_id='t1' ORDER BY created_at, id"
        )
      ).rows;
      expect(audit.map((row) => row['action'])).toEqual(['first', 'second', 'third']);
      expect(audit.every((row) => UUID_V7.test(String(row['id'])))).toBe(true);
      expect(audit.every((row) => row['actor_kind'] === 'user')).toBe(true);
      expect(
        (
          await db.query(
            'SELECT tenant_id, user_id, role_id, status FROM identity_tenant_role_assignments'
          )
        ).rows
      ).toEqual([{ tenant_id: 't1', user_id: 'owner', role_id: 'role-1', status: 'active' }]);
      expect(await new SqlServiceAccountStore(sqliteEngine(db)).get('t1', 'sa-1')).toMatchObject({
        ownerUserId: 'owner',
        scopes: ['model.invoke'],
        endpointScope: ['ep-1'],
        modelScope: ['m-1'],
        workspaceScope: ['w-1'],
        ipAllowlist: ['10.0.0.1'],
        revision: 3
      });
    } finally {
      await db.close();
    }
  }
});

it('gives an audit row written without an id a UUID v7, as the Web host does', async () => {
  const db = await SqliteDatabase.open(await legacyDatabase());
  try {
    await applyIdentitySqliteMigrations(db);
    await db.query(
      "INSERT INTO identity_audit_log(tenant_id,action,resource_type,resource_id,created_at) VALUES('t1','later','tenant','t1','2026-02-01T00:00:00.000Z')"
    );
    const rows = (
      await db.query(
        "SELECT id, action FROM identity_audit_log WHERE tenant_id='t1' ORDER BY created_at, id"
      )
    ).rows;
    expect(rows.at(-1)?.['action']).toBe('later');
    expect(String(rows.at(-1)?.['id'])).toMatch(UUID_V7);
  } finally {
    await db.close();
  }
});

it('clears a governance basis when the binding facts it witnessed change', async () => {
  const db = await SqliteDatabase.open(await legacyDatabase());
  try {
    await applyIdentitySqliteMigrations(db);
    const basis = (table: string) =>
      db
        .query(`SELECT governance_basis FROM ${table}`)
        .then(({ rows }) => rows[0]?.['governance_basis']);
    await db.query("UPDATE identity_tenant_role_assignments SET governance_basis='{}'");
    await db.query("UPDATE identity_tenant_roles SET governance_basis='{}'");
    expect(await basis('identity_tenant_role_assignments')).toBe('{}');
    await db.query("UPDATE identity_tenant_role_assignments SET status='revoked'");
    await db.query("UPDATE identity_tenant_roles SET permission_template='api_admin'");
    expect(await basis('identity_tenant_role_assignments')).toBeNull();
    expect(await basis('identity_tenant_roles')).toBeNull();
  } finally {
    await db.close();
  }
});
