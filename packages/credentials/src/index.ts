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
  type CredentialReader,
  type OpenedCredential,
  type PreparedCredentialRecord
} from './store.js';
export { InMemoryCredentialStore } from './memory.js';
export {
  SqlCredentialStore,
  credentialLockKey,
  credentialRecordsTable,
  type CredentialCommitChecks,
  type CredentialSecretsSource
} from './sql-store.js';
export { CredentialHost, createCredentialsPlugin } from './plugin.js';

export { openSqliteCredentialStore } from './sqlite.js';
export { migrateSqliteCredentialOwner } from './owner-migration.js';
