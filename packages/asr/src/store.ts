import type { AsrSettings, AsrUserPreference } from './types.js';

/**
 * ASR persistence contract, ported from the legacy Go
 * `asr/service.Repository`. Tenant and user scope are explicit on every
 * operation; missing rows return zero-value settings/preferences (not an
 * error), which callers treat as "not configured".
 */
export interface AsrStore {
  getSettings(tenantId: string): Promise<AsrSettings>;
  upsertSettings(tenantId: string, settings: AsrSettings): Promise<void>;
  getPreference(tenantId: string, userId: string): Promise<AsrUserPreference>;
  upsertPreference(tenantId: string, userId: string, preference: AsrUserPreference): Promise<void>;
}

/**
 * Credential sealing port (legacy `platform/secrets.Box`). Both store
 * adapters route sensitive config fields through this so the at-rest
 * contract stays identical across backends: non-empty sensitive values are
 * sealed on write and opened on read.
 */
export interface AsrCredentialCipher {
  seal(plaintext: string): string;
  open(ciphertext: string): string;
}

/** The keyring, which binds every ciphertext to the AAD it was sealed with. */
export interface AsrAccountCipher {
  seal(plaintext: string, aad: Uint8Array): Promise<string>;
  unseal(ciphertext: string, aad: Uint8Array): Promise<string>;
}
