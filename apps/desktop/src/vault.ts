/**
 * OS-keychain-backed master-key vault.
 *
 * The only encryption primitive used here is Electron's `safeStorage`, which
 * maps to macOS Keychain, Windows DPAPI and Linux libsecret/kwallet. There is
 * deliberately no plaintext file, no dev-key fallback and no environment
 * variable path: when the OS keychain is unavailable the vault reports
 * `unavailable` and every write fails closed. Linux's `basic_text` backend is
 * treated as unavailable — it is not a keychain.
 *
 * `safeStorage` is injected so this module stays Electron-free and testable;
 * the main process passes Electron's implementation.
 */

import { randomBytes } from 'node:crypto';
import { chmod, link, mkdir, readdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import type { ControlVaultStatus } from './control-core.js';
import { CONTROL_KEY_ID_PATTERN } from './protocol.js';

export interface SafeStorageLike {
  isEncryptionAvailable(): boolean;
  /** Linux only in Electron; absent elsewhere. */
  getSelectedStorageBackend?(): string;
  encryptString(plainText: string): Buffer;
  decryptString(encrypted: Buffer): string;
}

export type VaultErrorCode =
  | 'host_key_not_found'
  | 'host_key_unavailable'
  | 'host_key_decrypt_failed'
  | 'host_key_invalid_material'
  | 'host_key_id_invalid'
  | 'host_key_storage_failed';

export class VaultError extends Error {
  readonly code: VaultErrorCode;

  constructor(code: VaultErrorCode, message: string) {
    super(message);
    this.name = 'VaultError';
    this.code = code;
  }
}

export interface OsKeyVaultOptions {
  /** `<dataRoot>/vault`; created 0700 on first write. */
  directory: string;
  safeStorage: SafeStorageLike;
  /** Injected so tests and the main process agree without reading process.platform. */
  platform: string;
}

interface VaultEnvelope {
  v: 1;
  keyId: string;
  cipher: 'safeStorage';
  /** Standard base64 of the safeStorage ciphertext. */
  data: string;
}

const KEY_FILE_PATTERN = /^[a-z0-9][a-z0-9._-]{0,63}\.key$/;
const STRONG_LINUX_BACKENDS = new Set(['gnome_libsecret', 'kwallet', 'kwallet5', 'kwallet6']);

export class OsKeyVault {
  private readonly directory: string;
  private readonly safeStorage: SafeStorageLike;
  private readonly platform: string;

  constructor(options: OsKeyVaultOptions) {
    this.directory = options.directory;
    this.safeStorage = options.safeStorage;
    this.platform = options.platform;
  }

  async status(): Promise<ControlVaultStatus> {
    const availability = this.availability();
    if (availability.reason !== null) {
      return {
        state: 'unavailable',
        backend: 'os-keychain',
        keyCount: 0,
        reason: availability.reason
      };
    }
    try {
      const keyIds = await this.list();
      return { state: 'available', backend: 'os-keychain', keyCount: keyIds.length, reason: null };
    } catch {
      return {
        state: 'unavailable',
        backend: 'os-keychain',
        keyCount: 0,
        reason: 'vault_directory_unreadable'
      };
    }
  }

  async list(): Promise<string[]> {
    const entries = await readdir(this.directory, { withFileTypes: true }).catch(
      (error: NodeJS.ErrnoException) => {
        if (error.code === 'ENOENT') return [];
        throw new VaultError('host_key_storage_failed', '无法读取密钥库目录。');
      }
    );
    return entries
      .filter((entry) => entry.isFile() && KEY_FILE_PATTERN.test(entry.name))
      .map((entry) => entry.name.slice(0, -'.key'.length))
      .sort();
  }

  async get(keyId: string, createIfMissing = false): Promise<string> {
    this.assertKeyId(keyId);
    this.assertAvailable();
    const path = this.pathFor(keyId);
    let raw: string;
    try {
      raw = await readFile(path, 'utf8');
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
        if (createIfMissing) {
          const key = randomBytes(32).toString('base64');
          await this.writeAtomically(keyId, this.encryptEnvelope(keyId, key), true);
          return this.get(keyId);
        }
        throw new VaultError('host_key_not_found', '该密钥 ID 下没有存储密钥。');
      }
      throw new VaultError('host_key_storage_failed', '无法读取密钥库条目。');
    }
    const envelope = parseEnvelope(raw, keyId);
    let plaintext: string;
    try {
      plaintext = this.safeStorage.decryptString(Buffer.from(envelope.data, 'base64'));
    } catch {
      throw new VaultError(
        'host_key_decrypt_failed',
        'The stored key could not be decrypted by the OS keychain.'
      );
    }
    if (!isCanonicalMasterKey(plaintext)) {
      throw new VaultError(
        'host_key_invalid_material',
        'The decrypted key material is not a 32-byte base64 key.'
      );
    }
    return plaintext;
  }

  async put(keyId: string, masterKey: string): Promise<void> {
    this.assertKeyId(keyId);
    if (!isCanonicalMasterKey(masterKey)) {
      throw new VaultError(
        'host_key_invalid_material',
        'masterKey must be canonical base64 of exactly 32 bytes.'
      );
    }
    await this.writeAtomically(keyId, this.encryptEnvelope(keyId, masterKey));
  }

  private encryptEnvelope(keyId: string, masterKey: string): string {
    this.assertAvailable();
    let ciphertext: Buffer;
    try {
      ciphertext = this.safeStorage.encryptString(masterKey);
    } catch {
      throw new VaultError(
        'host_key_storage_failed',
        'The OS keychain refused to encrypt the key.'
      );
    }
    const envelope: VaultEnvelope = {
      v: 1,
      keyId,
      cipher: 'safeStorage',
      data: ciphertext.toString('base64')
    };
    return JSON.stringify(envelope);
  }

  async remove(keyId: string): Promise<void> {
    this.assertKeyId(keyId);
    // Idempotent: rotation cleanup may retry a removal that already succeeded.
    await rm(this.pathFor(keyId), { force: true });
  }

  private availability(): { reason: string | null } {
    if (!this.safeStorage.isEncryptionAvailable()) {
      return { reason: 'os_keychain_unavailable' };
    }
    if (this.platform === 'linux') {
      const backend =
        typeof this.safeStorage.getSelectedStorageBackend === 'function'
          ? this.safeStorage.getSelectedStorageBackend()
          : 'unknown';
      if (!STRONG_LINUX_BACKENDS.has(backend)) {
        return { reason: 'os_keychain_insecure_backend' };
      }
    }
    return { reason: null };
  }

  private assertAvailable(): void {
    const reason = this.availability().reason;
    if (reason !== null) {
      throw new VaultError(
        'host_key_unavailable',
        `The OS keychain is unavailable for key operations on this host (${reason}).`
      );
    }
  }

  private assertKeyId(keyId: string): void {
    if (!CONTROL_KEY_ID_PATTERN.test(keyId)) {
      throw new VaultError('host_key_id_invalid', 'keyId is malformed.');
    }
  }

  private pathFor(keyId: string): string {
    return join(this.directory, `${keyId}.key`);
  }

  private async writeAtomically(
    keyId: string,
    contents: string,
    createOnly = false
  ): Promise<void> {
    const target = this.pathFor(keyId);
    const temporary = join(this.directory, `.${keyId}.${randomBytes(6).toString('hex')}.tmp`);
    try {
      await mkdir(this.directory, { recursive: true, mode: 0o700 });
      await chmod(this.directory, 0o700).catch(() => undefined);
      await writeFile(temporary, contents, { mode: 0o600, flag: 'wx' });
      await chmod(temporary, 0o600).catch(() => undefined);
      if (createOnly) {
        // A racing process may already have published its fully written envelope.
        try {
          await link(temporary, target);
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
        }
      } else {
        await rename(temporary, target);
      }
    } catch {
      throw new VaultError('host_key_storage_failed', '无法写入密钥库条目。');
    } finally {
      await rm(temporary, { force: true }).catch(() => undefined);
    }
  }
}

/** Canonical base64 of exactly 32 bytes. */
export function isCanonicalMasterKey(value: unknown): value is string {
  if (typeof value !== 'string' || value.length !== 44) return false;
  if (!/^[A-Za-z0-9+/]{43}=$/.test(value)) return false;
  const raw = Buffer.from(value, 'base64');
  return raw.length === 32 && raw.toString('base64') === value;
}

function parseEnvelope(raw: string, keyId: string): VaultEnvelope {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw new VaultError('host_key_storage_failed', '密钥库条目不是有效的 JSON。');
  }
  if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new VaultError('host_key_storage_failed', '密钥库条目结构不符合预期。');
  }
  const record = parsed as Record<string, unknown>;
  if (
    record['v'] !== 1 ||
    record['keyId'] !== keyId ||
    record['cipher'] !== 'safeStorage' ||
    typeof record['data'] !== 'string'
  ) {
    throw new VaultError('host_key_storage_failed', '密钥库条目结构不符合预期。');
  }
  return { v: 1, keyId, cipher: 'safeStorage', data: record['data'] };
}
