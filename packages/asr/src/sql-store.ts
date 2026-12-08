import {
  applyDomainMigrations,
  defineTable,
  sqliteEngine,
  type EngineValue,
  type SqliteDriverPort,
  type StorageEngine
} from '@keeco/storage/driver';
import {
  ASR_DEFAULT_MODE,
  AsrError,
  type AsrMode,
  type AsrProvider,
  type AsrSettings,
  type AsrUserPreference,
  validAsrMode
} from './types.js';
import type { AsrAccountCipher, AsrStore } from './store.js';
import { openAsrConfig } from './sealing.js';

export const asrSettingsTable = defineTable({
  name: 'asr_settings',
  columns: {
    tenant_id: { type: 'text', primaryKey: true },
    enabled: { type: 'boolean' },
    provider: { type: 'text' },
    provider_config: { type: 'json' },
    updated_at: { type: 'timestamp' },
    sealed_config: { type: 'text', nullable: true },
    config_format: { type: 'text', nullable: true },
    reseal_failed_at: { type: 'timestamp', nullable: true }
  }
});

export const asrUserPreferencesTable = defineTable({
  name: 'asr_user_preferences',
  columns: {
    tenant_id: { type: 'text' },
    user_id: { type: 'text' },
    mode: { type: 'text' },
    provider: { type: 'text' },
    provider_config: { type: 'json' },
    updated_at: { type: 'timestamp' },
    account_id: { type: 'text', nullable: true },
    sealed_config: { type: 'text', nullable: true },
    config_format: { type: 'text', nullable: true },
    sealed_aad: { type: 'text', nullable: true },
    reseal_failed_at: { type: 'timestamp', nullable: true }
  },
  unique: [['tenant_id', 'user_id']],
  indexes: [
    { name: 'asr_user_preferences_account', columns: ['tenant_id', 'account_id'], unique: true }
  ]
});

/**
 * `config_format` names how a row's configuration is sealed; a reader never
 * infers it by trying to decrypt. NULL with no `sealed_config` is the Web
 * host's earlier row: `provider_config` holds sensitive fields sealed one by
 * one by the platform box without AAD.
 */
const SEALED = 'keyring-aad';
/** The personal host's earlier row: `sealed_aad` is the AAD it was sealed under. */
const HOST_OWNER = 'host-owner-aad';

const SETTINGS_COLUMNS =
  'tenant_id, enabled, provider, provider_config, sealed_config, config_format, updated_at';
const PREFERENCE_COLUMNS =
  'tenant_id, user_id, account_id, mode, provider, provider_config, sealed_config, config_format, sealed_aad';

type Row = Record<string, EngineValue>;

const encoder = new TextEncoder();

function settingsAad(tenantId: string, provider: string): Uint8Array {
  return encoder.encode(`asr-settings\0${tenantId}\0${provider}`);
}

function preferenceAad(tenantId: string, accountId: string, provider: string): Uint8Array {
  return encoder.encode(`asr-preference\0${tenantId}\0${accountId}\0${provider}`);
}

function configObject(text: string): Record<string, string> {
  const value: unknown = JSON.parse(text);
  if (
    !value ||
    typeof value !== 'object' ||
    Array.isArray(value) ||
    Object.values(value).some((entry) => typeof entry !== 'string')
  )
    throw new Error('asr_config_invalid');
  return value as Record<string, string>;
}

/** Resolves the caller a host authenticated to the account that owns its personal settings. */
export interface AsrAccountDirectory {
  accountOf(tenantId: string, userId: string): Promise<string | null>;
}

/** The Web host's directory: the active account linked to the caller's active membership. */
export function asrAccountDirectory(engine: StorageEngine): AsrAccountDirectory {
  return {
    async accountOf(tenantId, userId) {
      const { rows } = await engine.query(
        `SELECT m.account_id FROM identity_account_memberships m
           JOIN identity_accounts a ON a.id = m.account_id AND a.status = 'active'
           JOIN identity_users u ON u.id = m.user_id AND u.tenant_id = m.tenant_id AND u.status = 'active'
           LEFT JOIN identity_tenants t ON t.id = u.tenant_id
          WHERE m.user_id = ? AND m.tenant_id = ? AND m.status = 'linked'
            AND (u.tenant_id = '' OR t.status = 'active')`,
        [userId, tenantId]
      );
      return rows.length === 1 ? String(rows[0]!['account_id']) : null;
    }
  };
}

/** The personal host's directory: its owner, while the owner's user and tenant are active. */
export function asrHostOwnerDirectory(engine: StorageEngine): AsrAccountDirectory {
  return {
    async accountOf(tenantId, userId) {
      const { rows } = await engine.query(
        `SELECT h.owner_id FROM host_owners h
           JOIN identity_users u ON u.id = h.owner_user_id AND u.status = 'active'
           JOIN identity_tenants t ON t.id = h.tenant_id AND t.status = 'active'
          WHERE h.tenant_id = ? AND h.owner_user_id = ?`,
        [tenantId, userId]
      );
      return rows.length === 1 ? String(rows[0]!['owner_id']) : null;
    }
  };
}

export interface SqlAsrStoreOptions {
  readonly engine: StorageEngine;
  readonly directory: AsrAccountDirectory;
  readonly cipher: AsrAccountCipher;
  /** Opens a field of the Web host's earlier rows; a host without such rows leaves it out. */
  readonly openLegacyField?: (ciphertext: string) => string;
  /** The mode of a caller who has stored no preference. */
  readonly defaultMode?: AsrMode;
}

export interface AsrResealReport {
  readonly resealed: number;
  /** Rows that could not be opened: kept as they are and marked `reseal_failed_at`. */
  readonly failed: number;
  /** Preference rows bound to no account, which no caller can read. */
  readonly unbound: number;
}

/**
 * Speech settings and personal preferences on the host's engine. A
 * configuration is sealed whole under the keyring with the row identity as
 * AAD, so a ciphertext moved to another tenant, account or provider does not
 * open. A personal preference belongs to the account the host's directory
 * resolves; a caller it cannot resolve is refused.
 */
export class SqlAsrStore implements AsrStore {
  private readonly defaultMode: AsrMode;

  constructor(private readonly options: SqlAsrStoreOptions) {
    this.defaultMode = options.defaultMode ?? ASR_DEFAULT_MODE;
  }

  private async accountOf(tenantId: string, userId: string): Promise<string> {
    const accountId = await this.options.directory.accountOf(tenantId, userId);
    if (!accountId) throw new AsrError('asr_unavailable', '无法确认当前账号，请重新登录后再试。');
    return accountId;
  }

  private async openConfig(row: Row, aad: Uint8Array): Promise<Record<string, string>> {
    const format = row['config_format'];
    const sealed = row['sealed_config'];
    if (format === SEALED && typeof sealed === 'string')
      return configObject(await this.options.cipher.unseal(sealed, aad));
    if (format === HOST_OWNER && typeof sealed === 'string') {
      const legacyAad = await this.hostOwnerAad(row);
      return configObject(await this.options.cipher.unseal(sealed, encoder.encode(legacyAad)));
    }
    if (format === null && sealed === null && this.options.openLegacyField)
      return openAsrConfig(
        { open: this.options.openLegacyField },
        configObject(String(row['provider_config']))
      );
    throw new Error('asr_config_format_unreadable');
  }

  /** The AAD must name this row's owner, directly or as one of its earlier local accounts. */
  private async hostOwnerAad(row: Row): Promise<string> {
    const aad = row['sealed_aad'];
    const owner = row['account_id'];
    const provider = String(row['provider']);
    if (typeof aad !== 'string' || typeof owner !== 'string')
      throw new Error('speech_cipher_binding_invalid');
    if (aad === `asr-owner-config\0${owner}\0${provider}`) return aad;
    const { rows } = await this.options.engine.query(
      'SELECT account_id FROM host_owner_legacy_accounts WHERE owner_id = ?',
      [owner]
    );
    if (
      rows.some(
        (alias) => aad === `asr-account-config\0${String(alias['account_id'])}\0${provider}`
      )
    )
      return aad;
    throw new Error('speech_cipher_binding_invalid');
  }

  async getSettings(tenantId: string): Promise<AsrSettings> {
    const row = (
      await this.options.engine.query(
        `SELECT ${SETTINGS_COLUMNS} FROM asr_settings WHERE tenant_id = ?`,
        [tenantId]
      )
    ).rows[0];
    if (!row) return { tenantId, enabled: false, provider: '', config: {}, updatedAt: null };
    const provider = String(row['provider']);
    let config: Record<string, string>;
    try {
      config = await this.openConfig(row, settingsAad(tenantId, provider));
    } catch {
      throw new AsrError('asr_settings_read', '无法解密语音识别配置，请确认系统密钥可用。');
    }
    return {
      tenantId,
      enabled: row['enabled'] === 1,
      provider: provider as AsrProvider | '',
      config,
      updatedAt: new Date(String(row['updated_at']))
    };
  }

  /** An empty credential value is stored as given, which clears the credential. */
  async upsertSettings(tenantId: string, settings: AsrSettings): Promise<void> {
    const sealed = await this.options.cipher.seal(
      JSON.stringify(settings.config),
      settingsAad(tenantId, settings.provider)
    );
    await this.options.engine.query(
      `INSERT INTO asr_settings (tenant_id, enabled, provider, provider_config, sealed_config, config_format, reseal_failed_at, updated_at)
       VALUES (?, ?, ?, '{}', ?, ?, NULL, ?)
       ON CONFLICT (tenant_id) DO UPDATE SET
         enabled = excluded.enabled,
         provider = excluded.provider,
         provider_config = excluded.provider_config,
         sealed_config = excluded.sealed_config,
         config_format = excluded.config_format,
         reseal_failed_at = NULL,
         updated_at = excluded.updated_at`,
      [
        tenantId,
        settings.enabled ? 1 : 0,
        settings.provider,
        sealed,
        SEALED,
        new Date().toISOString()
      ]
    );
  }

  async getPreference(tenantId: string, userId: string): Promise<AsrUserPreference> {
    const accountId = await this.accountOf(tenantId, userId);
    const row = (
      await this.options.engine.query(
        `SELECT ${PREFERENCE_COLUMNS} FROM asr_user_preferences WHERE tenant_id = ? AND account_id = ?`,
        [tenantId, accountId]
      )
    ).rows[0];
    if (!row) return { tenantId, userId, mode: this.defaultMode, provider: '', config: {} };
    const provider = String(row['provider']);
    let config: Record<string, string>;
    try {
      config = await this.openConfig(row, preferenceAad(tenantId, accountId, provider));
    } catch {
      throw new AsrError('asr_preference_read', '无法解密个人语音配置，请确认系统密钥库可用。');
    }
    const mode = String(row['mode']).trim();
    return {
      tenantId,
      userId,
      mode: validAsrMode(mode) ? mode : this.defaultMode,
      provider: provider as AsrProvider | '',
      config
    };
  }

  /**
   * Replaces the account's preference. A row the account wrote through an
   * earlier membership is superseded; a row bound to another account is never
   * taken over.
   */
  async upsertPreference(
    tenantId: string,
    userId: string,
    preference: AsrUserPreference
  ): Promise<void> {
    const accountId = await this.accountOf(tenantId, userId);
    const sealed = await this.options.cipher.seal(
      JSON.stringify(preference.config),
      preferenceAad(tenantId, accountId, preference.provider)
    );
    await this.options.engine.transaction([
      {
        sql: 'DELETE FROM asr_user_preferences WHERE tenant_id = ? AND account_id = ? AND user_id <> ?',
        params: [tenantId, accountId, userId]
      },
      {
        sql: `INSERT INTO asr_user_preferences (tenant_id, user_id, account_id, mode, provider, provider_config, sealed_config, config_format, sealed_aad, reseal_failed_at, updated_at)
              VALUES (?, ?, ?, ?, ?, '{}', ?, ?, NULL, NULL, ?)
              ON CONFLICT (tenant_id, user_id) DO UPDATE SET
                account_id = excluded.account_id,
                mode = excluded.mode,
                provider = excluded.provider,
                provider_config = excluded.provider_config,
                sealed_config = excluded.sealed_config,
                config_format = excluded.config_format,
                sealed_aad = NULL,
                reseal_failed_at = NULL,
                updated_at = excluded.updated_at
              WHERE asr_user_preferences.account_id IS NULL
                 OR asr_user_preferences.account_id = excluded.account_id`,
        params: [
          tenantId,
          userId,
          accountId,
          preference.mode,
          preference.provider,
          sealed,
          SEALED,
          new Date().toISOString()
        ],
        expectRows: 1
      }
    ]);
  }

  /**
   * Seals every earlier row in the current format. A row that cannot be
   * opened stays as it is, marked `reseal_failed_at`, and is tried again on
   * the next run; nothing is deleted.
   */
  async resealLegacyConfigs(): Promise<AsrResealReport> {
    const report = { resealed: 0, failed: 0, unbound: 0, changed: 0 };
    const { engine } = this.options;
    for (const row of (
      await engine.query(
        `SELECT ${SETTINGS_COLUMNS} FROM asr_settings WHERE config_format IS NULL OR config_format <> ?`,
        [SEALED]
      )
    ).rows) {
      const tenantId = String(row['tenant_id']);
      report[
        await this.reseal(row, {
          table: 'asr_settings',
          columns: SETTINGS_COLUMNS,
          where: 'tenant_id = ?',
          key: [tenantId],
          aad: settingsAad(tenantId, String(row['provider']))
        })
      ] += 1;
    }
    for (const row of (
      await engine.query(
        `SELECT ${PREFERENCE_COLUMNS} FROM asr_user_preferences WHERE config_format IS NULL OR config_format <> ?`,
        [SEALED]
      )
    ).rows) {
      const tenantId = String(row['tenant_id']);
      const accountId = row['account_id'];
      if (typeof accountId !== 'string') {
        report.unbound += 1;
        continue;
      }
      report[
        await this.reseal(row, {
          table: 'asr_user_preferences',
          columns: PREFERENCE_COLUMNS,
          where: 'tenant_id = ? AND user_id = ?',
          key: [tenantId, String(row['user_id'])],
          aad: preferenceAad(tenantId, accountId, String(row['provider']))
        })
      ] += 1;
    }
    return { resealed: report.resealed, failed: report.failed, unbound: report.unbound };
  }

  private async reseal(
    row: Row,
    target: {
      table: 'asr_settings' | 'asr_user_preferences';
      columns: string;
      where: string;
      key: string[];
      aad: Uint8Array;
    }
  ): Promise<'resealed' | 'failed' | 'changed'> {
    const { engine, cipher } = this.options;
    const { table, columns, where, key, aad } = target;
    let sealed: string;
    try {
      sealed = await cipher.seal(JSON.stringify(await this.openConfig(row, aad)), aad);
    } catch {
      await engine.query(
        `UPDATE ${table} SET reseal_failed_at = ? WHERE ${where} AND (config_format IS NULL OR config_format <> ?)`,
        [new Date().toISOString(), ...key, SEALED]
      );
      return 'failed';
    }
    return engine.transact(async (tx) => {
      // Writing the row first holds it against every writer until commit.
      const held = (
        await tx.query(
          `UPDATE ${table} SET updated_at = updated_at WHERE ${where} RETURNING ${columns}`,
          key
        )
      ).rows[0];
      if (!held || Object.keys(row).some((column) => held[column] !== row[column]))
        return 'changed';
      await tx.query(
        `UPDATE ${table} SET ${table === 'asr_user_preferences' ? 'sealed_aad = NULL, ' : ''}provider_config = '{}', sealed_config = ?, config_format = ?, reseal_failed_at = NULL WHERE ${where}`,
        [sealed, SEALED, ...key]
      );
      return 'resealed';
    });
  }
}

/**
 * A SQLite host creates the schema when it opens, keys its owner's earlier
 * preference by the owner and its tenant user, and reseals earlier rows.
 */
export async function openSqliteAsrStore(
  database: SqliteDriverPort,
  cipher: AsrAccountCipher
): Promise<SqlAsrStore> {
  await applyDomainMigrations(database, 'asr', [
    {
      version: 1,
      statements: [
        {
          sql: `CREATE TABLE asr_account_preferences (
      account_id TEXT PRIMARY KEY REFERENCES identity_accounts(id),
      mode TEXT NOT NULL CHECK(mode IN ('browser','stream')),
      provider TEXT NOT NULL,
      sealed_config TEXT NOT NULL,
      updated_at TEXT NOT NULL
    )`
        }
      ]
    },
    {
      version: 2,
      statements: [
        {
          sql: 'SELECT p.account_id FROM asr_account_preferences p LEFT JOIN host_owner_legacy_accounts m ON m.account_id=p.account_id WHERE m.owner_id IS NULL',
          expectRows: 0
        },
        {
          script: true,
          sql: `
        CREATE TABLE host_speech_preferences (
          owner_id TEXT PRIMARY KEY REFERENCES host_owners(owner_id),
          mode TEXT NOT NULL CHECK(mode IN ('browser','stream')), provider TEXT NOT NULL,
          sealed_config TEXT NOT NULL, sealed_aad TEXT NOT NULL, updated_at TEXT NOT NULL);
        INSERT INTO host_speech_preferences
          SELECT m.owner_id,p.mode,p.provider,p.sealed_config,
            'asr-account-config'||char(0)||p.account_id||char(0)||p.provider,p.updated_at
          FROM asr_account_preferences p JOIN host_owner_legacy_accounts m ON m.account_id=p.account_id;
        DROP TABLE asr_account_preferences;
      `
        }
      ]
    },
    {
      version: 3,
      statements: [
        {
          sql: 'SELECT p.owner_id FROM host_speech_preferences p LEFT JOIN host_owners h ON h.owner_id=p.owner_id WHERE h.owner_id IS NULL',
          expectRows: 0
        },
        {
          sql: `CREATE TABLE asr_settings (
            tenant_id TEXT PRIMARY KEY,
            enabled INTEGER NOT NULL DEFAULT 0,
            provider TEXT NOT NULL DEFAULT '',
            provider_config TEXT NOT NULL DEFAULT '{}',
            updated_at TEXT NOT NULL,
            sealed_config TEXT,
            config_format TEXT,
            reseal_failed_at TEXT)`
        },
        {
          sql: `CREATE TABLE asr_user_preferences (
            tenant_id TEXT NOT NULL,
            user_id TEXT NOT NULL,
            mode TEXT NOT NULL CHECK(mode IN ('browser','stream')),
            provider TEXT NOT NULL,
            provider_config TEXT NOT NULL DEFAULT '{}',
            updated_at TEXT NOT NULL,
            account_id TEXT,
            sealed_config TEXT,
            config_format TEXT,
            sealed_aad TEXT,
            reseal_failed_at TEXT,
            PRIMARY KEY (tenant_id, user_id))`
        },
        {
          sql: 'CREATE UNIQUE INDEX asr_user_preferences_account ON asr_user_preferences(tenant_id, account_id)'
        },
        {
          sql: `INSERT INTO asr_user_preferences(tenant_id,user_id,account_id,mode,provider,provider_config,updated_at,sealed_config,config_format,sealed_aad)
            SELECT h.tenant_id,h.owner_user_id,p.owner_id,p.mode,p.provider,'{}',p.updated_at,p.sealed_config,'${HOST_OWNER}',p.sealed_aad
            FROM host_speech_preferences p JOIN host_owners h ON h.owner_id=p.owner_id`
        },
        { sql: 'DROP TABLE host_speech_preferences' }
      ]
    }
  ]);
  const engine = sqliteEngine(database);
  const store = new SqlAsrStore({
    engine,
    directory: asrHostOwnerDirectory(engine),
    cipher,
    defaultMode: 'stream'
  });
  await store.resealLegacyConfigs();
  return store;
}
