import {
  ASR_DEFAULT_MODE,
  type AsrMode,
  type AsrSettings,
  type AsrUserPreference,
  validAsrMode
} from './types.js';
import type { AsrCredentialCipher, AsrStore } from './store.js';
import { openAsrConfig, sealAsrConfig } from './sealing.js';

/**
 * In-memory ASR store (tests and no-database assemblies). Mirrors the
 * PostgreSQL adapter's observable contract: missing rows return zero values
 * (mode falls back to the browser default), and sensitive fields are sealed
 * at rest through the same cipher port.
 */
export class MemoryAsrStore implements AsrStore {
  private readonly settings = new Map<string, AsrSettings>();
  private readonly preferences = new Map<string, AsrUserPreference>();

  constructor(private readonly cipher: AsrCredentialCipher) {}

  async getSettings(tenantId: string): Promise<AsrSettings> {
    const stored = this.settings.get(tenantId);
    if (!stored) {
      return { tenantId, enabled: false, provider: '', config: {}, updatedAt: null };
    }
    return {
      ...stored,
      config: openAsrConfig(this.cipher, stored.config)
    };
  }

  async upsertSettings(tenantId: string, settings: AsrSettings): Promise<void> {
    this.settings.set(tenantId, {
      tenantId,
      enabled: settings.enabled,
      provider: settings.provider,
      config: sealAsrConfig(this.cipher, settings.config),
      updatedAt: new Date()
    });
  }

  async getPreference(tenantId: string, userId: string): Promise<AsrUserPreference> {
    const stored = this.preferences.get(`${tenantId}/${userId}`);
    if (!stored) {
      return {
        tenantId,
        userId,
        mode: ASR_DEFAULT_MODE,
        provider: '',
        config: {}
      };
    }
    const storedMode = stored.mode.trim();
    const mode: AsrMode = validAsrMode(storedMode) ? storedMode : ASR_DEFAULT_MODE;
    return { ...stored, mode, config: openAsrConfig(this.cipher, stored.config) };
  }

  async upsertPreference(
    tenantId: string,
    userId: string,
    preference: AsrUserPreference
  ): Promise<void> {
    this.preferences.set(`${tenantId}/${userId}`, {
      tenantId,
      userId,
      mode: preference.mode,
      provider: preference.provider,
      config: sealAsrConfig(this.cipher, preference.config)
    });
  }
}
