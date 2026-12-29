// The portable subpath: identical `SecretsError` class, zero Node builtins —
// this module sits inside the mobile trusted bundle's closure.
import { SecretsError } from '@keeco/secrets/portable';
import { CatalogError } from './catalog/types.js';
import type { ProviderRecord } from './catalog/types.js';

/**
 * Structural credential-box port: the envelope operations the resolver needs.
 * `SecretsBox` (the legacy AES-256-GCM envelope authority on Node) conforms
 * as-is; a non-Node host supplies its own OS-keystore-backed box with the
 * same seal/open semantics (the mobile trusted bundle adapts the native
 * secrets facility this way). `decrypt` THROWS on any failure — a stored
 * credential that cannot be opened is never a missing-value answer.
 */
export interface SealedCredentialBox {
  encrypt(plaintext: string, aad?: Uint8Array): string;
  decrypt(ciphertext: string, aad?: Uint8Array): string;
  sealedByActiveKey?(ciphertext: string, aad?: Uint8Array): boolean;
}

type Connection = Pick<ProviderRecord, 'id' | 'tenantId' | 'baseUrl'>;
type StoredConnection = Connection & Pick<ProviderRecord, 'credentialRef'>;
const boundPrefix = 'provider:v2:';

function connectionAad(connection: Connection): Uint8Array {
  return new TextEncoder().encode(
    JSON.stringify([
      'keeco.model-provider.v2',
      connection.tenantId,
      connection.id,
      new URL(connection.baseUrl).origin
    ])
  );
}

/** View-layer credential state, mirroring the legacy provider contract. */
export type CredentialStatus = 'ok' | 'unavailable' | 'missing';

/**
 * first two + last two characters, `***` between; anything at or below four
 * runes is fully masked. The plaintext key is never emitted anywhere else.
 */
export function maskApiKey(plaintext: string): string {
  const runes = [...plaintext];
  if (runes.length <= 4) return '*'.repeat(runes.length);
  return `${runes.slice(0, 2).join('')}***${runes.slice(-2).join('')}`;
}

export interface ProviderCredentialView {
  readonly hasCredential: boolean;
  readonly credentialStatus: CredentialStatus;
  readonly apiKeyPreview: string | null;
}

/** Opens legacy envelopes and seals catalog writes against their tenant, connection and origin. */
export class ProviderCredentialResolver {
  constructor(private readonly box: SealedCredentialBox) {}

  seal(plaintext: string, connection?: Connection): string {
    if (!connection) return this.box.encrypt(plaintext);
    return boundPrefix + this.box.encrypt(plaintext, connectionAad(connection));
  }

  resolve(provider: StoredConnection): string {
    if (!provider.credentialRef) {
      throw new CatalogError(
        'modelhub_credential_unavailable',
        503,
        `供应商 ${provider.id} 没有已保存的凭据。`
      );
    }
    try {
      return provider.credentialRef.startsWith(boundPrefix)
        ? this.box.decrypt(
            provider.credentialRef.slice(boundPrefix.length),
            connectionAad(provider)
          )
        : this.box.decrypt(provider.credentialRef);
    } catch (error) {
      if (error instanceof SecretsError) {
        throw new CatalogError(
          'modelhub_credential_unavailable',
          503,
          `无法打开供应商 ${provider.id} 的凭据：${error.message}`
        );
      }
      throw error;
    }
  }

  needsReencryption(provider: StoredConnection): boolean {
    if (!provider.credentialRef || !this.box.sealedByActiveKey) return false;
    try {
      return provider.credentialRef.startsWith(boundPrefix)
        ? !this.box.sealedByActiveKey(
            provider.credentialRef.slice(boundPrefix.length),
            connectionAad(provider)
          )
        : !this.box.sealedByActiveKey(provider.credentialRef);
    } catch {
      return true;
    }
  }

  reencrypt(provider: StoredConnection): string {
    return this.seal(this.resolve(provider), provider);
  }

  describe(provider: StoredConnection): ProviderCredentialView {
    if (!provider.credentialRef) {
      return { hasCredential: false, credentialStatus: 'missing', apiKeyPreview: null };
    }
    try {
      return {
        hasCredential: true,
        credentialStatus: 'ok',
        apiKeyPreview: maskApiKey(this.resolve(provider))
      };
    } catch {
      return { hasCredential: true, credentialStatus: 'unavailable', apiKeyPreview: null };
    }
  }
}
