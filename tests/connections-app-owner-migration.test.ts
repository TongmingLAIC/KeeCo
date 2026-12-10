import { mkdtemp, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { newEntityId } from '@keeco/ids';
import { SqliteDatabase } from '@keeco/storage';
import {
  SqlConnectionCoreStore,
  openSqliteConnectionCoreStore,
  type ProviderAppOwner
} from '@keeco/connections';

/**
 * 个人提供方应用所有者迁移（2026-10-30 计划 §固定契约 4）：v1 库升级到
 * v2 后旧 ID、外部账号/连接引用、旧秘密引用全部保留；无主 personal 不被
 * 认领；重开不重跑低版本迁移；已记录版本拒绝回退。V1_STATEMENTS 必须与
 * connection-core-store.ts 的 v1 语句逐字节相同——驱动按语句校验和核对
 * 已应用版本，任何漂移都会让本测试当场失败（同时是 v1 不可修改的绊线）。
 */

// prettier-ignore
const V1_STATEMENTS: { sql: string }[] = [
  {
    sql: `CREATE TABLE IF NOT EXISTS connection_provider_apps (
      id TEXT PRIMARY KEY,
      provider_id TEXT NOT NULL,
      app_type TEXT NOT NULL CHECK (app_type IN ('product','enterprise','personal')),
      client_type TEXT NOT NULL CHECK (client_type IN ('public','confidential')),
      tenant_id TEXT,
      tenant_scope TEXT NOT NULL DEFAULT '',
      client_id TEXT NOT NULL,
      secret_ref TEXT,
      redirect_uris TEXT NOT NULL DEFAULT '[]',
      status TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active','retired')),
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    )`
  },
  {
    sql: `CREATE UNIQUE INDEX IF NOT EXISTS connection_provider_apps_ident
      ON connection_provider_apps (provider_id, tenant_scope, client_id)`
  },
  {
    sql: `CREATE TABLE IF NOT EXISTS connection_external_accounts (
      id TEXT PRIMARY KEY,
      provider_id TEXT NOT NULL,
      provider_app_id TEXT NOT NULL,
      subject TEXT NOT NULL,
      tenant_key TEXT,
      label TEXT NOT NULL,
      first_seen_at TEXT NOT NULL,
      UNIQUE (provider_app_id, subject)
    )`
  },
  {
    sql: `CREATE TABLE IF NOT EXISTS connections (
      id TEXT PRIMARY KEY,
      tenant_id TEXT NOT NULL,
      user_id TEXT NOT NULL,
      provider_id TEXT NOT NULL,
      provider_app_id TEXT,
      external_account_id TEXT,
      auth_method TEXT NOT NULL,
      granted_scopes TEXT NOT NULL DEFAULT '[]',
      enabled_operations TEXT NOT NULL DEFAULT '[]',
      status TEXT NOT NULL DEFAULT 'active'
        CHECK (status IN ('active','reauth_required','revoke_pending','revoked')),
      credential_revision INTEGER NOT NULL DEFAULT 1,
      expires_at TEXT,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    )`
  },
  {
    sql: `CREATE UNIQUE INDEX IF NOT EXISTS connections_one_active
      ON connections (tenant_id, user_id, provider_app_id, external_account_id)
      WHERE status = 'active' AND provider_app_id IS NOT NULL AND external_account_id IS NOT NULL`
  },
  {
    sql: `CREATE INDEX IF NOT EXISTS connections_owner ON connections (tenant_id, user_id)`
  },
  {
    sql: `CREATE TABLE IF NOT EXISTS connection_auth_attempts (
      id TEXT PRIMARY KEY,
      tenant_id TEXT NOT NULL,
      user_id TEXT NOT NULL,
      initiator_kind TEXT NOT NULL,
      provider_id TEXT NOT NULL,
      provider_app_id TEXT,
      auth_method TEXT NOT NULL,
      connection_id TEXT,
      requested_scopes TEXT NOT NULL DEFAULT '[]',
      state_hash TEXT,
      return_to TEXT,
      status TEXT NOT NULL DEFAULT 'pending'
        CHECK (status IN ('pending','completed','failed','cancelled','expired')),
      failure_code TEXT,
      last_step TEXT,
      lease_owner TEXT,
      lease_until TEXT,
      expires_at TEXT,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    )`
  },
  {
    sql: `CREATE TABLE IF NOT EXISTS connection_preferences (
      tenant_id TEXT NOT NULL,
      user_id TEXT NOT NULL,
      level TEXT NOT NULL CHECK (level IN ('session','project','global')),
      ref_id TEXT NOT NULL,
      connector_id TEXT NOT NULL,
      connection_id TEXT NOT NULL,
      PRIMARY KEY (tenant_id, user_id, level, ref_id, connector_id)
    )`
  }
];

let dir: string;
let db: SqliteDatabase;
let store: SqlConnectionCoreStore;

beforeAll(async () => {
  dir = await mkdtemp(join(tmpdir(), 'keeco-connections-owner-mig-'));
  const path = join(dir, 'core.db');
  // 旧运行时：只应用 v1，落进升级前的历史数据。
  const v1Db = await SqliteDatabase.open(path);
  await v1Db.migrate('connections-core', 1, V1_STATEMENTS);
  await v1Db.query(
    `INSERT INTO connection_provider_apps
      (id, provider_id, app_type, client_type, tenant_id, tenant_scope, client_id,
       secret_ref, redirect_uris, status, created_at, updated_at)
     VALUES
      ('legacy-personal-1','feishu','personal','public','tenant-legacy','tenant-legacy','legacy-p',
       'provider-app/legacy-personal-1','[]','active','2026-10-29T00:00:00Z','2026-10-29T00:00:00Z'),
      ('legacy-enterprise-1','feishu','enterprise','confidential','tenant-legacy','tenant-legacy','legacy-e',
       'provider-app/legacy-enterprise-1','[]','active','2026-10-29T00:00:00Z','2026-10-29T00:00:00Z'),
      ('legacy-product-a','feishu','product','public','tenant-a','tenant-a','legacy-shared',
       NULL,'[]','active','2026-10-29T00:00:00Z','2026-10-29T00:00:00Z'),
      ('legacy-product-b','feishu','product','public','tenant-b','tenant-b','legacy-shared',
       NULL,'[]','active','2026-10-29T00:00:00Z','2026-10-29T00:00:00Z')`
  );
  await v1Db.query(
    `INSERT INTO connection_external_accounts
      (id, provider_id, provider_app_id, subject, tenant_key, label, first_seen_at)
     VALUES ('legacy-ext-1','feishu','legacy-personal-1','legacy-subject',NULL,'Legacy','2026-10-29T00:00:00Z')`
  );
  await v1Db.query(
    `INSERT INTO connections
      (id, tenant_id, user_id, provider_id, provider_app_id, external_account_id, auth_method,
       granted_scopes, enabled_operations, status, credential_revision, expires_at, created_at, updated_at)
     VALUES ('legacy-conn-1','tenant-legacy','user-legacy','feishu','legacy-personal-1','legacy-ext-1',
       'device-code','[]','[]','active',1,NULL,'2026-10-29T00:00:00Z','2026-10-29T00:00:00Z')`
  );
  await v1Db.close();
  // 新运行时：重开同一数据库，v1 被跳过（校验和核对），v2 追加所有者列。
  db = await SqliteDatabase.open(path);
  store = await openSqliteConnectionCoreStore(db);
});

afterAll(async () => {
  await db.close();
  await rm(dir, { recursive: true, force: true });
});

describe('connections-core v1 → v2 (personal provider app owners)', () => {
  it('replaces the v1 tenant unique key with the three class-isolated partial indexes', async () => {
    const indexes = (
      await db.query(
        `SELECT name FROM sqlite_master
         WHERE type='index' AND tbl_name='connection_provider_apps'`
      )
    ).rows.map((row) => String(row['name']));
    expect(indexes).not.toContain('connection_provider_apps_ident');
    for (const name of [
      'connection_provider_apps_product_ident',
      'connection_provider_apps_enterprise_ident',
      'connection_provider_apps_personal_ident'
    ]) {
      expect(indexes).toContain(name);
    }
  });

  it('preserves legacy rows, references and secret partitions without claiming owners', async () => {
    const personal = await store.appOf('legacy-personal-1');
    expect(personal).toMatchObject({
      appType: 'personal',
      tenantId: 'tenant-legacy',
      clientId: 'legacy-p',
      secretRef: 'provider-app/legacy-personal-1',
      owner: null
    });
    expect((await store.connectionOf('legacy-conn-1'))?.displayLabel).toBe('Legacy');
    expect(personal?.updatedAt).toBe('2026-10-29T00:00:00Z');
    const enterprise = await store.appOf('legacy-enterprise-1');
    expect(enterprise).toMatchObject({ appType: 'enterprise', owner: null });

    // 外部账号与连接引用仍指向旧 appId；ID 与引用一律不重写。
    const account = (
      await db.query(
        `SELECT provider_app_id FROM connection_external_accounts WHERE id='legacy-ext-1'`
      )
    ).rows[0];
    expect(account?.['provider_app_id']).toBe('legacy-personal-1');
    const connection = await store.connectionOf('legacy-conn-1');
    expect(connection).toMatchObject({
      providerAppId: 'legacy-personal-1',
      externalAccountId: 'legacy-ext-1',
      status: 'active'
    });
  });

  it('writes new owned personal apps after the upgrade and keeps them apart from legacy rows', async () => {
    const owner: ProviderAppOwner = { kind: 'account', id: newEntityId() };
    const fresh = await store.saveApp({
      providerId: 'feishu',
      appType: 'personal',
      clientType: 'public',
      clientId: 'legacy-p',
      tenantId: 'tenant-legacy',
      redirectUris: [],
      owner
    });
    expect(fresh.appId).not.toBe('legacy-personal-1');
    expect(fresh.owner).toEqual(owner);
    // 旧行保持无主、不被认领。
    expect((await store.appOf('legacy-personal-1'))?.owner).toBeNull();
    // owner 过滤只看到新行；租户列表两行都在（保留不删除）。
    expect((await store.listApps({ owner, providerId: 'feishu' })).map((app) => app.appId)).toEqual(
      [fresh.appId]
    );
    expect(
      (await store.listApps({ providerId: 'feishu', tenantId: 'tenant-legacy' })).map(
        (app) => app.appId
      )
    ).toContain('legacy-personal-1');
  });

  it('upgrades anomalous tenant-scoped product rows alongside a legitimate product', async () => {
    // 旧存储允许 product 带 tenantId：同 provider/clientId 跨租户两行在 v1
    // 旧键下合法。v2 升级不得失败；两行都原样保留（owner null、租户不变、
    // 不删不并），也不再构成当前有效产品。
    for (const legacyId of ['legacy-product-a', 'legacy-product-b']) {
      expect(await store.appOf(legacyId)).toMatchObject({
        appType: 'product',
        owner: null,
        updatedAt: '2026-10-29T00:00:00Z'
      });
    }
    expect((await store.appOf('legacy-product-a'))?.tenantId).toBe('tenant-a');
    expect((await store.appOf('legacy-product-b'))?.tenantId).toBe('tenant-b');

    // 同 clientId 的合法全局产品照常登记：定位键只认 tenant_id IS NULL 的
    // 合法行，异常行不与之冲突、也不被它认领或覆盖。
    const legitimate = await store.saveApp({
      providerId: 'feishu',
      appType: 'product',
      clientType: 'public',
      clientId: 'legacy-shared',
      tenantId: null,
      redirectUris: []
    });
    expect(legitimate.tenantId).toBeNull();
    expect(legitimate.owner).toBeNull();
    const again = await store.saveApp({
      providerId: 'feishu',
      appType: 'product',
      clientType: 'public',
      clientId: 'legacy-shared',
      tenantId: null,
      redirectUris: []
    });
    expect(again.appId).toBe(legitimate.appId);

    // 异常行不被改动；全局（tenantId=null）列表只看到合法产品。
    expect((await store.appOf('legacy-product-a'))?.updatedAt).toBe('2026-10-29T00:00:00Z');
    expect(
      (await store.listApps({ providerId: 'feishu', tenantId: null })).map((app) => app.appId)
    ).toEqual([legitimate.appId]);
    // product 新写带租户在升级后的运行时直接拒绝。
    await expect(
      store.saveApp({
        providerId: 'feishu',
        appType: 'product',
        clientType: 'public',
        clientId: 'legacy-shared',
        tenantId: 'tenant-a',
        redirectUris: []
      })
    ).rejects.toMatchObject({ code: 'connection_core_invalid' });
  });

  it('is idempotent on reopen and refuses to re-run or downgrade recorded versions', async () => {
    const beforeVersion = (
      await db.query(`SELECT version FROM keeco_schema_versions WHERE domain='connections-core'`)
    ).rows[0];
    const beforeConnection = await store.connectionOf('legacy-conn-1');
    const beforeApp = await store.appOf('legacy-personal-1');
    await db.close();
    db = await SqliteDatabase.open(join(dir, 'core.db'));
    // 重开后再 migrate：已记录的迁移被跳过，版本和旧数据保持不变。
    store = await openSqliteConnectionCoreStore(db);
    // 旧运行时（只认识 v1）对已升级的库必须拒绝，不回退。
    await expect(db.migrate('connections-core', 1, V1_STATEMENTS)).rejects.toMatchObject({
      code: 'sqlite_domain_schema_newer_than_runtime'
    });
    const version = (
      await db.query(`SELECT version FROM keeco_schema_versions WHERE domain='connections-core'`)
    ).rows[0];
    expect(version).toEqual(beforeVersion);
    expect(await store.connectionOf('legacy-conn-1')).toEqual(beforeConnection);
    expect(await store.appOf('legacy-personal-1')).toEqual(beforeApp);
  });
});
