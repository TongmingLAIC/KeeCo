import { CredentialError, type CredentialKey } from './key.js';

/**
 * Presence only. Configuration surfaces use this and never receive the payload.
 * `writable` is true while this process can replace the record.
 */
export interface CredentialRecordInfo {
  readonly configured: boolean;
  readonly writable: boolean;
}

export interface CredentialRecordEntry {
  readonly key: CredentialKey;
}

/** One opened record. The payload is whatever its owning plugin stored. */
export interface OpenedCredential {
  readonly tenantId: string;
  readonly payload: unknown;
}

/** Prepared by the credential owner; ciphertext is bound to this exact address.
 * A trusted transaction coordinator may publish it with its domain records. */
export interface PreparedCredentialRecord {
  readonly tenantId: string;
  readonly key: CredentialKey;
  readonly sealedPayload: string;
}

/** Trusted SQL assertion on the credential transaction, after all domain/key writes.
 * Lock authority rows through COMMIT where concurrent writers must serialize.
 * Time-dependent predicates must use the database's wall clock, not transaction time. */
export interface CredentialCommitCheck {
  readonly sql: string;
  readonly params: readonly (string | number | null)[];
  readonly expectRows: number;
}

export function snapshotCredentialCommitCheck(check: CredentialCommitCheck) {
  if (!Number.isSafeInteger(check.expectRows) || check.expectRows < 0 || !check.sql.trim())
    throw new Error('credential_commit_guard_invalid');
  return { sql: check.sql, params: [...check.params], expectRows: check.expectRows };
}

/** Host-only database reader, valid only while a credential mutation callback runs.
 * Domain owners can recheck their own rows without borrowing another connection.
 * SQL and parameters must come from the trusted store implementation. */
export interface CredentialMutationReader {
  /** Optional adapter capability. Registration is callback-scoped, snapshots the
   * SQL/parameters, and checks on this same connection immediately before COMMIT.
   * Consumers requiring it must reject unsupported adapters; a callback check
   * is not a replacement for this final boundary. */
  beforeCommit?(checks: readonly CredentialCommitCheck[]): void;
  query(
    sql: string,
    params: readonly (string | number | null)[]
  ): Promise<{
    rows: Record<string, unknown>[];
  }>;
}

/**
 * Plugin-owned credential records. The payload is opaque JSON: the seam
 * stores and returns it, and only the owning plugin interprets the fields.
 * `modifyRecord` is the ordinary write. Returning undefined leaves the record
 * untouched. A prepared encrypted record can instead be published by a trusted
 * coordinator in the same transaction as its domain's version and lifecycle.
 */
export interface CredentialStore {
  prepareRecord(
    tenantId: string,
    key: CredentialKey,
    payload: unknown
  ): Promise<PreparedCredentialRecord>;
  readRecord(
    tenantId: string,
    key: CredentialKey,
    reader?: CredentialMutationReader
  ): Promise<unknown | undefined>;
  describeRecord(tenantId: string, key: CredentialKey): Promise<CredentialRecordInfo>;
  listRecords(tenantId: string): Promise<readonly CredentialRecordEntry[]>;
  modifyRecord(
    tenantId: string,
    key: CredentialKey,
    mutate: (
      current: unknown | undefined,
      reader?: CredentialMutationReader
    ) => Promise<unknown | undefined> | unknown | undefined
  ): Promise<unknown | undefined>;
  deleteRecord(tenantId: string, key: CredentialKey): Promise<void>;
  /** Delete only when guard permits and the observed sealed record is unchanged.
   * False includes a concurrent replacement; true also covers an observed absence.
   * The guard must not assume a held transaction or a credential writer lock. */
  deleteRecordIf(
    tenantId: string,
    key: CredentialKey,
    guard: () => Promise<boolean> | boolean
  ): Promise<boolean>;
  /**
   * The single record for this key across tenants. Webhook ingress has no
   * tenant until the owning plugin opens the payload. Zero records is
   * unconfigured. More than one is ambiguous and must not be guessed.
   */
  readSole(key: CredentialKey): Promise<OpenedCredential | undefined>;
}

/** A grant payload is a JSON object. Arrays and scalars are not records. */
export function assertGrantPayload(value: unknown): Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    throw new CredentialError(
      'credential_invalid_payload',
      'Credential payload must be a JSON object.'
    );
  }
  let encoded: string | undefined;
  try {
    encoded = JSON.stringify(value);
  } catch {
    throw new CredentialError(
      'credential_invalid_payload',
      'Credential payload must be a JSON object.'
    );
  }
  if (typeof encoded !== 'string') {
    throw new CredentialError(
      'credential_invalid_payload',
      'Credential payload must be a JSON object.'
    );
  }
  const roundTrip: unknown = JSON.parse(encoded);
  if (typeof roundTrip !== 'object' || roundTrip === null || Array.isArray(roundTrip)) {
    throw new CredentialError(
      'credential_invalid_payload',
      'Credential payload must be a JSON object.'
    );
  }
  return roundTrip as Record<string, unknown>;
}
