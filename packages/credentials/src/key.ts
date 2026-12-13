import { isEntityId } from '@keeco/ids';
declare const credentialKeyBrand: unique symbol;

/**
 * Address of one plugin-owned credential record: `<scope>/<id>`.
 * `scope` is the plugin that writes the payload. `id` is that plugin's
 * installation handle. The slash keeps the address out of any bare identifier.
 */
export type CredentialKey = string & { readonly [credentialKeyBrand]: true };

const SEGMENT = /^[a-z][a-z0-9-]*$/;

export function credentialKey(scope: string, id: string): CredentialKey {
  for (const [kind, segment] of [
    ['scope', scope],
    ['id', id]
  ] as const) {
    if (!SEGMENT.test(segment) && !(kind === 'id' && isEntityId(segment))) {
      throw new CredentialError(
        'credential_invalid_key',
        'Credential key segments must be lowercase identifiers.'
      );
    }
  }
  return `${scope}/${id}` as CredentialKey;
}

export function parseCredentialKey(value: string): CredentialKey {
  const segments = value.split('/');
  const scope = segments[0];
  const id = segments[1];
  if (segments.length !== 2 || scope === undefined || id === undefined) {
    throw new CredentialError('credential_invalid_key', 'Credential key must be "<scope>/<id>".');
  }
  return credentialKey(scope, id);
}

export function credentialKeyScope(key: CredentialKey): string {
  return key.slice(0, key.indexOf('/'));
}

export function credentialKeyId(key: CredentialKey): string {
  return key.slice(key.indexOf('/') + 1);
}

export type CredentialErrorCode =
  | 'credential_invalid_key'
  | 'credential_invalid_payload'
  | 'credential_ambiguous'
  | 'credential_unreadable'
  | 'credential_readonly'
  | 'credential_conflict';

export class CredentialError extends Error {
  constructor(
    readonly code: CredentialErrorCode,
    message: string
  ) {
    super(message);
    this.name = 'CredentialError';
  }
}
