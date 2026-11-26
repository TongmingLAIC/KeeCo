export {
  CredentialError,
  credentialKey,
  credentialKeyId,
  credentialKeyScope,
  parseCredentialKey,
  type CredentialErrorCode,
  type CredentialKey
} from './key.js';
export {
  assertGrantPayload,
  type CredentialRecordEntry,
  type CredentialRecordInfo,
  type CredentialStore,
  type CredentialMutationReader,
  type CredentialCommitCheck,
  type OpenedCredential,
  type PreparedCredentialRecord
} from './store.js';
export { InMemoryCredentialStore } from './memory.js';
export { PgCredentialStore } from './pg.js';
export { CredentialHost, createCredentialsPlugin } from './plugin.js';

export {
  SqliteCredentialStore,
  type CredentialOwnerDatabase,
  type CredentialSecretsSource
} from './sqlite.js';
