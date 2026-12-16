import { feishuOAuthConfig } from '../feishu-login-config.js';
import {
  defineTable,
  sqliteEngine,
  type EngineStatement,
  type EngineValue,
  type SqliteDatabase,
  type StorageEngine
} from '@keeco/storage';
import { applyDomainMigrations } from '@keeco/storage/driver';
import { brandingProfileSeed, openSqliteBranding } from './branding-store.js';

export type LoginHostRow = Record<string, unknown> & {
  id: string;
  hostname: string;
  is_default: boolean;
};
export interface LoginHostReader {
  list(): Promise<LoginHostRow[]>;
  get(id: string): Promise<LoginHostRow | undefined>;
}
export interface LoginHostTransaction extends LoginHostReader {
  findHostname(hostname: string): Promise<LoginHostRow | undefined>;
  hasDefault(): Promise<boolean>;
  clearDefaults(): Promise<void>;
  insert(row: LoginHostRow): Promise<LoginHostRow>;
  update(id: string, row: LoginHostRow): Promise<LoginHostRow>;
}
export interface LoginHostStore extends LoginHostReader {
  within<T>(work: (tx: LoginHostTransaction) => Promise<T>): Promise<T>;
  resolveOAuthHostAlias(alias: string): Promise<string>;
  getOAuth(hostId: string, provider: string): Promise<Record<string, unknown> | undefined>;
  putOAuth(values: unknown[]): Promise<void>;
}
export const loginHostFields = [
  'id',
  'hostname',
  'display_name',
  'is_default',
  'password_enabled',
  'email_otp_enabled',
  'feishu_enabled',
  'dingtalk_enabled',
  'wecom_enabled',
  'smtp_host',
  'smtp_port',
  'smtp_username',
  'smtp_password_sealed',
  'smtp_from_address',
  'smtp_from_name',
  'smtp_use_tls'
] as const;

const COORDINATION = 'platform-login-hosts';
const HOST_COLUMNS = [...loginHostFields, 'created_at', 'updated_at'];
const HOST_READ = `SELECT ${HOST_COLUMNS.map((field) => 'h.' + field).join(', ')},
  o.enabled,o.client_id,o.redirect_uri,o.auth_url,o.token_url,o.user_info_url,
  CASE WHEN o.client_secret_sealed IS NOT NULL AND o.client_secret_sealed <> '' THEN 1 ELSE 0 END AS has_client_secret
  FROM platform_login_hosts h
  LEFT JOIN platform_oauth_settings o ON o.host_id=h.id AND o.provider='feishu'`;
const HOST_FLAGS = [
  'is_default',
  'password_enabled',
  'email_otp_enabled',
  'feishu_enabled',
  'dingtalk_enabled',
  'wecom_enabled',
  'smtp_use_tls'
];
const HOST_DEFAULTS: Record<string, EngineValue> = {
  display_name: '',
  is_default: 0,
  password_enabled: 1,
  email_otp_enabled: 0,
  feishu_enabled: 0,
  dingtalk_enabled: 0,
  wecom_enabled: 0,
  smtp_host: '',
  smtp_port: 587,
  smtp_username: '',
  smtp_password_sealed: null,
  smtp_from_address: '',
  smtp_from_name: '',
  smtp_use_tls: 1
};
const OAUTH_FIELDS = [
  'host_id',
  'provider',
  'enabled',
  'client_id',
  'client_secret_sealed',
  'event_verification_token_sealed',
  'event_encrypt_key_sealed',
  'messaging_enabled',
  'redirect_uri',
  'scope',
  'auth_url',
  'token_url',
  'user_info_url',
  'extra_config'
];
const OAUTH_COLUMNS = [...OAUTH_FIELDS, 'created_at', 'updated_at'].join(', ');
const OAUTH_FLAGS = ['enabled', 'messaging_enabled'];
const OAUTH_KEPT_WHEN_BLANK = [
  'client_id',
  'redirect_uri',
  'scope',
  'auth_url',
  'token_url',
  'user_info_url'
];
const OAUTH_KEPT_WHEN_ABSENT = [
  'client_secret_sealed',
  'event_verification_token_sealed',
  'event_encrypt_key_sealed'
];

const hostOf = (row: Record<string, EngineValue>): LoginHostRow =>
  ({
    ...row,
    ...Object.fromEntries(HOST_FLAGS.map((flag) => [flag, row[flag] === 1]))
  }) as LoginHostRow;

function readHost(row: Record<string, EngineValue>): LoginHostRow {
  const host = hostOf(Object.fromEntries(HOST_COLUMNS.map((key) => [key, row[key]!])));
  return {
    ...host,
    feishu_oauth_ready: feishuOAuthConfig(host.hostname, row, row.has_client_secret === 1).ready
  };
}

function stored(value: unknown, fallback: EngineValue): EngineValue {
  if (value === undefined) return fallback;
  if (typeof value === 'boolean') return value ? 1 : 0;
  if (value === null || typeof value === 'string' || typeof value === 'number') return value;
  throw new Error('invalid_login_host_value');
}

class HostTransaction implements LoginHostTransaction {
  readonly statements: EngineStatement[] = [];
  constructor(
    private readonly engine: StorageEngine,
    private readonly hostInserted?: (hostId: string) => EngineStatement
  ) {}
  async list() {
    return (
      await this.engine.query(`${HOST_READ} ORDER BY h.is_default DESC, h.hostname`)
    ).rows.map(readHost);
  }
  private async one(column: 'id' | 'hostname', value: string) {
    const row = (await this.engine.query(`${HOST_READ} WHERE h.${column}=?`, [value])).rows[0];
    return row && readHost(row);
  }
  get(id: string) {
    return this.one('id', id);
  }
  findHostname(hostname: string) {
    return this.one('hostname', hostname);
  }
  async hasDefault() {
    return (
      (await this.engine.query('SELECT id FROM platform_login_hosts WHERE is_default')).rows
        .length > 0
    );
  }
  async clearDefaults() {
    this.statements.push({
      sql: 'UPDATE platform_login_hosts SET is_default=?, updated_at=? WHERE is_default',
      params: [0, new Date().toISOString()]
    });
  }
  async insert(row: LoginHostRow) {
    const now = new Date().toISOString();
    const values: Record<string, EngineValue> = { created_at: now, updated_at: now };
    for (const field of loginHostFields)
      values[field] = stored(row[field], HOST_DEFAULTS[field] ?? null);
    const columns = Object.keys(values);
    this.statements.push({
      sql: `INSERT INTO platform_login_hosts (${columns.join(', ')}) VALUES (${columns.map(() => '?').join(', ')})`,
      params: Object.values(values),
      expectRows: 1
    });
    if (this.hostInserted) this.statements.push(this.hostInserted(row.id));
    return hostOf(values);
  }
  /** Applies only while the host still has the default flag the caller read. */
  async update(id: string, row: LoginHostRow) {
    const current = await this.get(id);
    if (!current) throw new Error('login_host_missing');
    const values: Record<string, EngineValue> = {};
    for (const field of loginHostFields)
      if (field !== 'id' && field !== 'hostname')
        values[field] = stored(row[field], stored(current[field], null));
    values['updated_at'] = new Date().toISOString();
    this.statements.push({
      sql: `UPDATE platform_login_hosts SET ${Object.keys(values)
        .map((column) => `${column}=?`)
        .join(', ')} WHERE id=? AND is_default=?`,
      params: [...Object.values(values), id, current.is_default ? 1 : 0],
      expectRows: 1
    });
    return { ...current, ...hostOf(values), id, hostname: current.hostname };
  }
}

export interface LoginHostSchema {
  /** A statement the host adds to every host insert. */
  hostInserted?: (hostId: string) => EngineStatement;
  /** Whether an OAuth alias names a stored host; otherwise the alias is the host id. */
  storedAliases?: boolean;
}

/** Login hosts and their OAuth settings on every host; the host supplies the engine. */
export class SqlLoginHostStore implements LoginHostStore {
  constructor(
    private readonly engine: StorageEngine,
    private readonly schema: LoginHostSchema = {}
  ) {}
  list() {
    return new HostTransaction(this.engine).list();
  }
  get(id: string) {
    return new HostTransaction(this.engine).get(id);
  }
  /** The writes of `work` commit together after it returns, or not at all. */
  within<T>(work: (tx: LoginHostTransaction) => Promise<T>) {
    return this.engine.coordinate(COORDINATION, async () => {
      const tx = new HostTransaction(this.engine, this.schema.hostInserted);
      const result = await work(tx);
      if (tx.statements.length > 0) await this.engine.transaction(tx.statements);
      return result;
    });
  }
  /** A stored alias keeps naming its host after the default host changes. */
  async resolveOAuthHostAlias(alias: string) {
    if (!this.schema.storedAliases) return alias;
    return this.engine.coordinate(COORDINATION, async () => {
      const existing = (
        await this.engine.query('SELECT host_id FROM platform_login_host_aliases WHERE alias=?', [
          alias
        ])
      ).rows[0];
      if (existing) return String(existing['host_id']);
      const host = (await this.engine.query('SELECT id FROM platform_login_hosts WHERE is_default'))
        .rows[0];
      if (!host)
        throw Object.assign(new Error('No default login host configured'), {
          statusCode: 503,
          code: 'login_host_unavailable'
        });
      await this.engine.query(
        'INSERT INTO platform_login_host_aliases (alias, host_id) VALUES (?, ?)',
        [alias, String(host['id'])]
      );
      return String(host['id']);
    });
  }
  async getOAuth(hostId: string, provider: string): Promise<Record<string, unknown> | undefined> {
    const row = (
      await this.engine.query(
        `SELECT ${OAUTH_COLUMNS} FROM platform_oauth_settings WHERE host_id=? AND provider=?`,
        [hostId, provider]
      )
    ).rows[0];
    return (
      row && {
        ...row,
        ...Object.fromEntries(OAUTH_FLAGS.map((flag) => [flag, row[flag] === 1])),
        extra_config: JSON.parse(String(row['extra_config'])) as unknown
      }
    );
  }
  /** A blank field, an absent secret and an absent extra configuration keep the stored value. */
  async putOAuth(values: unknown[]) {
    const params = OAUTH_FIELDS.map((field, index): EngineValue => {
      const value = values[index];
      if (OAUTH_FLAGS.includes(field)) return value ? 1 : 0;
      if (value === null || value === undefined) return null;
      return typeof value === 'string' ? value : JSON.stringify(value);
    });
    const extraConfig = params[OAUTH_FIELDS.indexOf('extra_config')] ?? null;
    params[OAUTH_FIELDS.indexOf('extra_config')] = extraConfig ?? '{}';
    const now = new Date().toISOString();
    await this.engine.query(
      `INSERT INTO platform_oauth_settings (${OAUTH_COLUMNS})
       VALUES (${OAUTH_FIELDS.map(() => '?').join(',')},?,?)
       ON CONFLICT (host_id, provider) DO UPDATE SET
         ${OAUTH_FLAGS.map((column) => `${column} = excluded.${column}`).join(',\n         ')},
         ${OAUTH_KEPT_WHEN_BLANK.map((column) => `${column} = COALESCE(NULLIF(excluded.${column}, ''), platform_oauth_settings.${column})`).join(',\n         ')},
         ${OAUTH_KEPT_WHEN_ABSENT.map((column) => `${column} = COALESCE(excluded.${column}, platform_oauth_settings.${column})`).join(',\n         ')},
         extra_config = CASE WHEN CAST(? AS TEXT) IS NULL THEN platform_oauth_settings.extra_config ELSE excluded.extra_config END,
         updated_at = excluded.updated_at`,
      [...params, now, now, extraConfig]
    );
  }
}

const flag = (field: string, fallback: 0 | 1) =>
  `${field}=CASE WHEN COALESCE(json_extract(record,'$.${field}'),${fallback}) THEN 1 ELSE 0 END`;
const text = (field: string) => `${field}=COALESCE(json_extract(record,'$.${field}'),'')`;
const copied = (field: string) => `${field}=json_extract(record,'$.${field}')`;

export const loginHostsTable = defineTable({
  name: 'platform_login_hosts',
  columns: {
    id: { type: 'text', primaryKey: true },
    hostname: { type: 'text' },
    display_name: { type: 'text' },
    is_default: { type: 'boolean' },
    password_enabled: { type: 'boolean' },
    email_otp_enabled: { type: 'boolean' },
    feishu_enabled: { type: 'boolean' },
    dingtalk_enabled: { type: 'boolean' },
    wecom_enabled: { type: 'boolean' },
    smtp_host: { type: 'text' },
    smtp_port: { type: 'integer' },
    smtp_username: { type: 'text' },
    smtp_password_sealed: { type: 'text', nullable: true },
    smtp_from_address: { type: 'text' },
    smtp_from_name: { type: 'text' },
    smtp_use_tls: { type: 'boolean' },
    created_at: { type: 'timestamp' },
    updated_at: { type: 'timestamp' }
  },
  unique: [['hostname']]
});

export const loginHostOauthSettingsTable = defineTable({
  name: 'platform_oauth_settings',
  columns: {
    host_id: { type: 'text' },
    provider: { type: 'text' },
    enabled: { type: 'boolean' },
    client_id: { type: 'text' },
    client_secret_sealed: { type: 'text', nullable: true },
    event_verification_token_sealed: { type: 'text', nullable: true },
    event_encrypt_key_sealed: { type: 'text', nullable: true },
    messaging_enabled: { type: 'boolean' },
    redirect_uri: { type: 'text' },
    scope: { type: 'text' },
    auth_url: { type: 'text' },
    token_url: { type: 'text' },
    user_info_url: { type: 'text' },
    extra_config: { type: 'json' },
    created_at: { type: 'timestamp' },
    updated_at: { type: 'timestamp' }
  },
  unique: [['host_id', 'provider']]
});

/** A SQLite host creates the login host schema when it opens; the Web host's comes from `migrations/`. */
export async function openSqliteLoginHostStore(
  database: SqliteDatabase
): Promise<SqlLoginHostStore> {
  await applyDomainMigrations(database, 'platform-login-hosts', [
    {
      version: 1,
      statements: [
        {
          sql: `CREATE TABLE platform_login_hosts(id TEXT PRIMARY KEY,hostname TEXT NOT NULL UNIQUE,record TEXT NOT NULL CHECK(json_valid(record)))`
        },
        {
          sql: `CREATE UNIQUE INDEX platform_login_host_default ON platform_login_hosts((1)) WHERE json_extract(record,'$.is_default')=1`
        },
        {
          sql: `CREATE TABLE platform_login_host_revision(singleton INTEGER PRIMARY KEY CHECK(singleton=1),revision INTEGER NOT NULL)`
        },
        { sql: `INSERT INTO platform_login_host_revision VALUES(1,0)` },
        {
          sql: `CREATE TABLE platform_oauth_settings(host_id TEXT NOT NULL REFERENCES platform_login_hosts(id),provider TEXT NOT NULL,
        record TEXT NOT NULL CHECK(json_valid(record)),PRIMARY KEY(host_id,provider))`
        }
      ]
    },
    {
      version: 2,
      statements: [
        {
          sql: 'CREATE TABLE platform_login_host_aliases(alias TEXT PRIMARY KEY,host_id TEXT NOT NULL REFERENCES platform_login_hosts(id))'
        }
      ]
    }
  ]);
  // Columns are added in place: other tables reference platform_login_hosts(id).
  await database.migrate('platform-login-host-columns', 1, [
    { sql: 'DROP INDEX platform_login_host_default' },
    ...[
      "display_name TEXT NOT NULL DEFAULT ''",
      'is_default INTEGER NOT NULL DEFAULT 0',
      'password_enabled INTEGER NOT NULL DEFAULT 1',
      'email_otp_enabled INTEGER NOT NULL DEFAULT 0',
      'feishu_enabled INTEGER NOT NULL DEFAULT 0',
      'dingtalk_enabled INTEGER NOT NULL DEFAULT 0',
      'wecom_enabled INTEGER NOT NULL DEFAULT 0',
      "smtp_host TEXT NOT NULL DEFAULT ''",
      'smtp_port INTEGER NOT NULL DEFAULT 587',
      "smtp_username TEXT NOT NULL DEFAULT ''",
      'smtp_password_sealed TEXT',
      "smtp_from_address TEXT NOT NULL DEFAULT ''",
      "smtp_from_name TEXT NOT NULL DEFAULT ''",
      'smtp_use_tls INTEGER NOT NULL DEFAULT 1',
      "created_at TEXT NOT NULL DEFAULT ''",
      "updated_at TEXT NOT NULL DEFAULT ''"
    ].map((column) => ({ sql: `ALTER TABLE platform_login_hosts ADD COLUMN ${column}` })),
    {
      sql: `UPDATE platform_login_hosts SET ${[
        text('display_name'),
        flag('is_default', 0),
        flag('password_enabled', 1),
        flag('email_otp_enabled', 0),
        flag('feishu_enabled', 0),
        flag('dingtalk_enabled', 0),
        flag('wecom_enabled', 0),
        text('smtp_host'),
        "smtp_port=COALESCE(json_extract(record,'$.smtp_port'),587)",
        text('smtp_username'),
        copied('smtp_password_sealed'),
        text('smtp_from_address'),
        text('smtp_from_name'),
        flag('smtp_use_tls', 1),
        copied('created_at'),
        copied('updated_at')
      ].join(',')}`
    },
    { sql: 'ALTER TABLE platform_login_hosts DROP COLUMN record' },
    {
      sql: 'CREATE UNIQUE INDEX platform_login_hosts_single_default ON platform_login_hosts((1)) WHERE is_default'
    },
    { sql: 'DROP TABLE platform_login_host_revision' },
    ...[
      'enabled INTEGER NOT NULL DEFAULT 0',
      "client_id TEXT NOT NULL DEFAULT ''",
      'client_secret_sealed TEXT',
      'event_verification_token_sealed TEXT',
      'event_encrypt_key_sealed TEXT',
      'messaging_enabled INTEGER NOT NULL DEFAULT 0',
      "redirect_uri TEXT NOT NULL DEFAULT ''",
      "scope TEXT NOT NULL DEFAULT ''",
      "auth_url TEXT NOT NULL DEFAULT ''",
      "token_url TEXT NOT NULL DEFAULT ''",
      "user_info_url TEXT NOT NULL DEFAULT ''",
      "extra_config TEXT NOT NULL DEFAULT '{}' CHECK(json_valid(extra_config))",
      "created_at TEXT NOT NULL DEFAULT ''",
      "updated_at TEXT NOT NULL DEFAULT ''"
    ].map((column) => ({ sql: `ALTER TABLE platform_oauth_settings ADD COLUMN ${column}` })),
    {
      sql: `UPDATE platform_oauth_settings SET ${[
        flag('enabled', 0),
        text('client_id'),
        copied('client_secret_sealed'),
        copied('event_verification_token_sealed'),
        copied('event_encrypt_key_sealed'),
        flag('messaging_enabled', 0),
        text('redirect_uri'),
        text('scope'),
        text('auth_url'),
        text('token_url'),
        text('user_info_url'),
        "extra_config=COALESCE(json_extract(record,'$.extra_config'),'{}')",
        copied('created_at'),
        copied('updated_at')
      ].join(',')}`
    },
    { sql: 'ALTER TABLE platform_oauth_settings DROP COLUMN record' }
  ]);
  await openSqliteBranding(database);
  return new SqlLoginHostStore(sqliteEngine(database), {
    hostInserted: brandingProfileSeed,
    storedAliases: true
  });
}
