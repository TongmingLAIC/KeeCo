import type { EngineResult, EngineValue, StorageTransaction } from '@keeco/storage/driver';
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

/** A record is read through this instead of the store's engine: an open transaction. */
export interface CredentialReader {
  query(sql: string, params?: readonly EngineValue[]): Promise<EngineResult>;
}

/**
 * Plugin-owned credential records. The payload is opaque JSON: the seam
 * stores and returns it, and only the owning plugin interprets the fields.
 * A prepared encrypted record can be published by a trusted coordinator in
 * the same transaction as its domain's version and lifecycle.
 *
 * Both writes return the stored payload, or the current one when the callback
 * returns undefined and leaves the record untouched. Both reject
 * `credential_conflict`, having written nothing, when the sealed record is no
 * longer the one the callback was given.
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
    reader?: CredentialReader
  ): Promise<unknown | undefined>;
  describeRecord(tenantId: string, key: CredentialKey): Promise<CredentialRecordInfo>;
  listRecords(tenantId: string): Promise<readonly CredentialRecordEntry[]>;
  /**
   * Holds the record against other `modifyRecord` calls for as long as
   * `mutate` runs. `mutate` may be slow and may use any store, this one
   * included for another key; what it writes elsewhere commits on its own.
   */
  modifyRecord(
    tenantId: string,
    key: CredentialKey,
    mutate: (current: unknown | undefined) => Promise<unknown | undefined> | unknown | undefined
  ): Promise<unknown | undefined>;
  /**
   * One transaction over the record and everything `work` writes through
   * `tx`: all of it commits, or none when `work` rejects. `work` does fast
   * database work only and reaches the database through `tx` alone. A store
   * without a database passes no `tx`.
   */
  transactRecord(
    tenantId: string,
    key: CredentialKey,
    work: (
      current: unknown | undefined,
      tx?: StorageTransaction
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
