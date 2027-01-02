import { AsrError, isAsrSensitiveField } from './types.js';
import type { AsrCredentialCipher } from './store.js';

/**
 * Sealing helpers shared by the store adapters (legacy
 * `asr/repository/postgres` encryptConfig/decryptConfig). Non-empty sensitive
 * values are sealed at rest; empty sensitive values pass through unchanged so
 * "credential cleared" round-trips. A ciphertext that will not open is a data
 * corruption signal, never silently dropped.
 */
export function sealAsrConfig(
  cipher: AsrCredentialCipher,
  config: Readonly<Record<string, string>>
): Record<string, string> {
  const sealed: Record<string, string> = {};
  for (const [key, value] of Object.entries(config)) {
    sealed[key] = isAsrSensitiveField(key) && value.trim() !== '' ? cipher.seal(value) : value;
  }
  return sealed;
}

export function openAsrConfig(
  cipher: Pick<AsrCredentialCipher, 'open'>,
  sealed: Readonly<Record<string, string>>
): Record<string, string> {
  const config: Record<string, string> = {};
  for (const [key, value] of Object.entries(sealed)) {
    if (isAsrSensitiveField(key) && value.trim() !== '') {
      try {
        config[key] = cipher.open(value);
      } catch {
        // Legacy: errors.New("ASR 仓库：无法解密提供方凭据")
        throw new AsrError('asr_settings_read', 'ASR 仓库：无法解密提供方凭据');
      }
      continue;
    }
    config[key] = value;
  }
  return config;
}
