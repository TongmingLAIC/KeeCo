import type { Pool, QueryResultRow } from 'pg';
import {
  ASR_DEFAULT_MODE,
  AsrError,
  type AsrMode,
  type AsrProvider,
  type AsrSettings,
  type AsrUserPreference,
  validAsrMode
} from './types.js';
import type { AsrCredentialCipher, AsrStore } from './store.js';
import { openAsrConfig, sealAsrConfig } from './sealing.js';

/**
 * PostgreSQL ASR store (P15 batch 4), ported from the legacy Go
 * `asr/repository/postgres`. Statements are constant and parameterized,
 * byte-identical to the legacy SQL; provider credential fields are sealed
 * with the platform secrets box before storage and opened on read. Missing
 * rows return zero values (not an error).
 */

interface SettingsRow extends QueryResultRow {
  enabled: boolean;
  provider: string;
  provider_config: Record<string, string> | string | null;
  updated_at: Date;
}

interface PreferenceRow extends QueryResultRow {
  mode: string;
  provider: string;
  provider_config: Record<string, string> | string | null;
  updated_at: Date;
}

/** Legacy getSettingsSQL. */
const GET_SETTINGS_SQL = `
	SELECT enabled, provider, provider_config, updated_at
	FROM asr_settings
	WHERE tenant_id = $1`;

/** Legacy upsertSettingsSQL. */
const UPSERT_SETTINGS_SQL = `
	INSERT INTO asr_settings (tenant_id, enabled, provider, provider_config, updated_at)
	VALUES ($1, $2, $3, $4, now())
	ON CONFLICT (tenant_id) DO UPDATE SET
		enabled = EXCLUDED.enabled,
		provider = EXCLUDED.provider,
		provider_config = EXCLUDED.provider_config,
		updated_at = now()`;

/** Legacy getPreferenceSQL. */
const GET_PREFERENCE_SQL = `
	SELECT mode, provider, provider_config, updated_at
	FROM asr_user_preferences
	WHERE tenant_id = $1 AND user_id = $2`;

/** Legacy upsertPreferenceSQL. */
const UPSERT_PREFERENCE_SQL = `
	INSERT INTO asr_user_preferences (tenant_id, user_id, mode, provider, provider_config, updated_at)
	VALUES ($1, $2, $3, $4, $5, now())
	ON CONFLICT (tenant_id, user_id) DO UPDATE SET
		mode = EXCLUDED.mode,
		provider = EXCLUDED.provider,
		provider_config = EXCLUDED.provider_config,
		updated_at = now()`;

/** pg returns jsonb already parsed; the legacy driver returned raw bytes. */
function rawConfig(
  value: SettingsRow['provider_config'],
  corruptMessage: string
): Record<string, string> {
  if (value === null || value === undefined) return {};
  if (typeof value === 'string') {
    if (value === '') return {};
    try {
      return JSON.parse(value) as Record<string, string>;
    } catch {
      throw new AsrError('asr_settings_read', corruptMessage);
    }
  }
  return value;
}

export class PgAsrStore implements AsrStore {
  constructor(
    private readonly pool: Pool,
    private readonly cipher: AsrCredentialCipher
  ) {}

  async getSettings(tenantId: string): Promise<AsrSettings> {
    const result = await this.pool.query<SettingsRow>(GET_SETTINGS_SQL, [tenantId]);
    const row = result.rows[0];
    if (!row) {
      return { tenantId, enabled: false, provider: '', config: {}, updatedAt: null };
    }
    return {
      tenantId,
      enabled: row.enabled,
      provider: row.provider as AsrProvider | '',
      config: openAsrConfig(
        this.cipher,
        rawConfig(row.provider_config, 'asr repository: corrupt provider config')
      ),
      updatedAt: row.updated_at
    };
  }

  /** Legacy UpsertSettings: an empty credential value clears the stored credential. */
  async upsertSettings(tenantId: string, settings: AsrSettings): Promise<void> {
    const sealed = sealAsrConfig(this.cipher, settings.config);
    await this.pool.query(UPSERT_SETTINGS_SQL, [
      tenantId,
      settings.enabled,
      settings.provider,
      JSON.stringify(sealed)
    ]);
  }

  async getPreference(tenantId: string, userId: string): Promise<AsrUserPreference> {
    const result = await this.pool.query<PreferenceRow>(GET_PREFERENCE_SQL, [tenantId, userId]);
    const row = result.rows[0];
    if (!row) {
      return { tenantId, userId, mode: ASR_DEFAULT_MODE, provider: '', config: {} };
    }
    const storedMode = row.mode.trim();
    const mode: AsrMode = validAsrMode(storedMode) ? storedMode : ASR_DEFAULT_MODE;
    return {
      tenantId,
      userId,
      mode,
      provider: row.provider as AsrProvider | '',
      config: openAsrConfig(
        this.cipher,
        rawConfig(row.provider_config, 'asr repository: corrupt user provider config')
      )
    };
  }

  async upsertPreference(
    tenantId: string,
    userId: string,
    preference: AsrUserPreference
  ): Promise<void> {
    const sealed = sealAsrConfig(this.cipher, preference.config);
    await this.pool.query(UPSERT_PREFERENCE_SQL, [
      tenantId,
      userId,
      preference.mode,
      preference.provider,
      JSON.stringify(sealed)
    ]);
  }
}
