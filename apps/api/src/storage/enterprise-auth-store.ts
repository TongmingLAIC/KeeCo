import {
  defineTable,
  sqliteEngine,
  type EngineValue,
  type SqliteDatabase,
  type StorageEngine
} from '@keeco/storage';

export interface EnterpriseAuthStore {
  list(tenantId: string): Promise<Record<string, unknown>[]>;
  get(tenantId: string, provider: string): Promise<Record<string, unknown> | undefined>;
  put(values: unknown[]): Promise<void>;
  disable(tenantId: string, provider: string): Promise<void>;
}

const COLUMNS =
  'tenant_id, provider, enabled, corp_id, client_id, client_secret_sealed, redirect_uri, scope, auth_url, token_url, user_info_url, extra_config, created_at, updated_at';
const KEPT_WHEN_BLANK = [
  'corp_id',
  'client_id',
  'redirect_uri',
  'scope',
  'auth_url',
  'token_url',
  'user_info_url'
];

const settingsOf = (row: Record<string, EngineValue>): Record<string, unknown> => ({
  ...row,
  enabled: row['enabled'] === 1,
  extra_config: JSON.parse(String(row['extra_config'])) as unknown
});

/** Tenant sign-in provider settings of every host; the host supplies the engine. */
export class SqlEnterpriseAuthStore implements EnterpriseAuthStore {
  constructor(private readonly engine: StorageEngine) {}
  async list(tenantId: string) {
    return (
      await this.engine.query(
        `SELECT ${COLUMNS} FROM enterprise_auth_settings WHERE tenant_id=? ORDER BY provider`,
        [tenantId]
      )
    ).rows.map(settingsOf);
  }
  async get(tenantId: string, provider: string) {
    const row = (
      await this.engine.query(
        `SELECT ${COLUMNS} FROM enterprise_auth_settings WHERE tenant_id=? AND provider=?`,
        [tenantId, provider]
      )
    ).rows[0];
    return row && settingsOf(row);
  }
  /** A blank field, an absent secret and an absent extra configuration keep the stored value. */
  async put(values: unknown[]) {
    const [tenantId, provider, enabled, ...rest] = values;
    const text = rest.slice(0, 8).map((value) => (value === null ? null : String(value)));
    const extraConfig = rest[8] === null || rest[8] === undefined ? null : String(rest[8]);
    const now = new Date().toISOString();
    await this.engine.query(
      `INSERT INTO enterprise_auth_settings (${COLUMNS})
       VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?)
       ON CONFLICT (tenant_id, provider) DO UPDATE SET
         enabled = excluded.enabled,
         ${KEPT_WHEN_BLANK.map((column) => `${column} = COALESCE(NULLIF(excluded.${column}, ''), enterprise_auth_settings.${column})`).join(',\n         ')},
         client_secret_sealed = COALESCE(excluded.client_secret_sealed, enterprise_auth_settings.client_secret_sealed),
         extra_config = CASE WHEN CAST(? AS TEXT) IS NULL THEN enterprise_auth_settings.extra_config ELSE excluded.extra_config END,
         updated_at = excluded.updated_at`,
      [
        String(tenantId),
        String(provider),
        enabled ? 1 : 0,
        ...text,
        extraConfig ?? '{}',
        now,
        now,
        extraConfig
      ]
    );
  }
  async disable(tenantId: string, provider: string) {
    await this.engine.query(
      'UPDATE enterprise_auth_settings SET enabled=?, updated_at=? WHERE tenant_id=? AND provider=?',
      [0, new Date().toISOString(), tenantId, provider]
    );
  }
}

export const enterpriseAuthSettingsTable = defineTable({
  name: 'enterprise_auth_settings',
  columns: {
    tenant_id: { type: 'text' },
    provider: { type: 'text' },
    enabled: { type: 'boolean' },
    corp_id: { type: 'text' },
    client_id: { type: 'text' },
    client_secret_sealed: { type: 'text', nullable: true },
    redirect_uri: { type: 'text' },
    scope: { type: 'text' },
    auth_url: { type: 'text' },
    token_url: { type: 'text' },
    user_info_url: { type: 'text' },
    extra_config: { type: 'json' },
    created_at: { type: 'timestamp' },
    updated_at: { type: 'timestamp' }
  },
  unique: [['tenant_id', 'provider']]
});

/** A SQLite host creates the settings schema when it opens; the Web host's comes from `migrations/`. */
export async function openSqliteEnterpriseAuthStore(
  database: SqliteDatabase
): Promise<SqlEnterpriseAuthStore> {
  await database.migrate('enterprise-auth-settings', 1, [
    {
      sql: `CREATE TABLE enterprise_auth_settings(tenant_id TEXT NOT NULL REFERENCES identity_tenants(id),provider TEXT NOT NULL,record TEXT NOT NULL CHECK(json_valid(record)),PRIMARY KEY(tenant_id,provider))`
    }
  ]);
  await database.migrate(
    'enterprise-auth-setting-columns',
    1,
    [
      { sql: 'ALTER TABLE enterprise_auth_settings RENAME TO enterprise_auth_setting_records' },
      {
        sql: `CREATE TABLE enterprise_auth_settings(
        tenant_id TEXT NOT NULL REFERENCES identity_tenants(id), provider TEXT NOT NULL,
        enabled INTEGER NOT NULL, corp_id TEXT NOT NULL, client_id TEXT NOT NULL,
        client_secret_sealed TEXT, redirect_uri TEXT NOT NULL, scope TEXT NOT NULL,
        auth_url TEXT NOT NULL, token_url TEXT NOT NULL, user_info_url TEXT NOT NULL,
        extra_config TEXT NOT NULL CHECK(json_valid(extra_config)),
        created_at TEXT NOT NULL, updated_at TEXT NOT NULL, PRIMARY KEY(tenant_id,provider))`
      },
      {
        sql: `INSERT INTO enterprise_auth_settings (tenant_id, provider, enabled, corp_id, client_id,
          client_secret_sealed, redirect_uri, scope, auth_url, token_url, user_info_url,
          extra_config, created_at, updated_at)
        SELECT tenant_id, provider,
          CASE WHEN json_extract(record,'$.enabled') THEN 1 ELSE 0 END,
          COALESCE(json_extract(record,'$.corp_id'),''), COALESCE(json_extract(record,'$.client_id'),''),
          json_extract(record,'$.client_secret_sealed'),
          COALESCE(json_extract(record,'$.redirect_uri'),''), COALESCE(json_extract(record,'$.scope'),''),
          COALESCE(json_extract(record,'$.auth_url'),''), COALESCE(json_extract(record,'$.token_url'),''),
          COALESCE(json_extract(record,'$.user_info_url'),''),
          COALESCE(json_extract(record,'$.extra_config'),'{}'),
          json_extract(record,'$.created_at'), json_extract(record,'$.updated_at')
        FROM enterprise_auth_setting_records`
      },
      { sql: 'DROP TABLE enterprise_auth_setting_records' }
    ],
    { rebuild: true }
  );
  return new SqlEnterpriseAuthStore(sqliteEngine(database));
}
