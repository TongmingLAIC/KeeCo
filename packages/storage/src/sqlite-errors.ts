/**
 * Stable failure taxonomy for the SQLite single-owner transport.
 *
 * The worker thread and the owner class always reject with these codes (the
 * Error message carries the same token, optionally followed by native detail),
 * so local assemblies can branch on disk-full / read-only / corrupt /
 * future-schema / second-owner conditions instead of parsing prose. Native
 * SQLite result codes raised inside the worker are classified here once —
 * adapters never see raw driver messages as their contract.
 */

/** Conditions the SQLite owner can fail with, as stable machine-readable codes. */
export type SqliteOwnerErrorCode =
  /** Another process holds the OS owner lock (BEGIN EXCLUSIVE on the .owner journal). */
  | 'sqlite_owner_locked'
  /** SQLite reported a full disk (SQLITE_FULL) or an unwritable directory. */
  | 'sqlite_disk_full'
  /** EC-08 capacity admission: free space is below the host's write
   * reservation — denied BEFORE any SQLite work (cleanup/retry possible).
   * An actual mid-write ENOSPC stays 'sqlite_disk_full'. */
  | 'sqlite_write_reservation_exhausted'
  /** The database file or its directory is read-only (SQLITE_READONLY). */
  | 'sqlite_readonly'
  /** The file is not a database, or integrity failed (SQLITE_CORRUPT / NOTADB). */
  | 'sqlite_corrupt'
  /** The file was written by a newer runtime schema (PRAGMA user_version check). */
  | 'sqlite_schema_newer_than_runtime'
  | 'sqlite_hardlink_not_supported'
  /** The owner open did not become ready within its deadline. */
  | 'sqlite_open_deadline'
  /** The owner is closed or closing; all queued work is rejected. */
  | 'sqlite_owner_closed'
  | 'sqlite_queue_full'
  | 'sqlite_request_limit'
  | 'sqlite_request_deadline'
  | 'sqlite_result_limit'
  /** An expectRows/changes guard failed inside a transaction — batch rolled back. */
  | 'sqlite_compare_and_swap_failed'
  /** An enlisted host lifetime was revoked before the worker commit boundary. */
  | 'sqlite_lifecycle_revoked'
  /** A command was issued on the driver from inside its own open transaction's work. */
  | 'sqlite_transaction_reentered'
  /** An open transaction issued no command for the idle bound and was rolled back. */
  | 'sqlite_transaction_idle'
  /** A transaction handle was used after its transaction ended. */
  | 'sqlite_transaction_ended'
  | 'sqlite_migration_checksum_mismatch'
  | 'sqlite_domain_schema_newer_than_runtime'
  | 'sqlite_domain_migration_gap'
  /** A rebuild migration step left a foreign key violation; the step was rolled back. */
  | 'sqlite_migration_foreign_key_violation'
  | 'sqlite_script_parameters_forbidden'
  /** A read row holds an INTEGER outside the JS safe-integer range (R22):
   *  returned lossy by default — the owner rejects instead of corrupting. */
  | 'sqlite_integer_out_of_range'
  | 'sqlite_dependents_not_drained'
  /** A host-supplied portable driver is missing required members (E 批 driver port). */
  | 'sqlite_driver_shape'
  /** A statement failed for a reason outside the classes above (still typed). */
  | 'sqlite_query_failed'
  /** The open itself failed before classification was possible. */
  | 'sqlite_open_failed';

const CODES: readonly SqliteOwnerErrorCode[] = [
  'sqlite_owner_locked',
  'sqlite_disk_full',
  'sqlite_write_reservation_exhausted',
  'sqlite_readonly',
  'sqlite_corrupt',
  'sqlite_schema_newer_than_runtime',
  'sqlite_hardlink_not_supported',
  'sqlite_open_deadline',
  'sqlite_owner_closed',
  'sqlite_queue_full',
  'sqlite_request_limit',
  'sqlite_request_deadline',
  'sqlite_result_limit',
  'sqlite_compare_and_swap_failed',
  'sqlite_lifecycle_revoked',
  'sqlite_transaction_reentered',
  'sqlite_transaction_idle',
  'sqlite_transaction_ended',
  'sqlite_migration_checksum_mismatch',
  'sqlite_domain_schema_newer_than_runtime',
  'sqlite_domain_migration_gap',
  'sqlite_migration_foreign_key_violation',
  'sqlite_script_parameters_forbidden',
  'sqlite_integer_out_of_range',
  'sqlite_dependents_not_drained',
  'sqlite_driver_shape',
  'sqlite_query_failed',
  'sqlite_open_failed'
];

export class SqliteOwnerError extends Error {
  readonly code: SqliteOwnerErrorCode;
  constructor(code: SqliteOwnerErrorCode, message?: string, options?: { cause?: unknown }) {
    // Keep the bare token as the message unless native detail is attached, so
    // existing substring assertions keep matching while callers get the code.
    // `options.cause` carries structured detail (e.g. the per-dependent
    // reasons of a failed close drain) without widening the taxonomy face.
    super(message ?? code, options);
    this.name = 'SqliteOwnerError';
    this.code = code;
  }
}

const KNOWN = new Set<string>(CODES);

/** True when a message is exactly one of the stable tokens above. */
export function isSqliteOwnerErrorCode(message: string): message is SqliteOwnerErrorCode {
  return KNOWN.has(message);
}

/**
 * Classify a driver-level failure from the worker thread into the taxonomy.
 * `context` distinguishes the exclusive owner-lock acquisition (a second
 * process) from ordinary statement-level busy contention.
 */
export function classifySqliteFailure(
  error: unknown,
  context: 'open' | 'query'
): SqliteOwnerErrorCode {
  const code =
    typeof error === 'object' && error !== null ? (error as { code?: unknown }).code : undefined;
  const message =
    typeof error === 'object' &&
    error !== null &&
    typeof (error as { message?: unknown }).message === 'string'
      ? (error as { message: string }).message
      : String(error);
  const native = typeof code === 'string' && code.startsWith('SQLITE_') ? code : null;
  const text = `${native ?? ''} ${message}`;
  if (native === 'SQLITE_FULL' || /database or disk is full|disk full/i.test(text))
    return 'sqlite_disk_full';
  if (
    native === 'SQLITE_READONLY' ||
    /readonly database|read-only file|attempt to write a readonly/i.test(text)
  )
    return 'sqlite_readonly';
  if (
    native === 'SQLITE_CORRUPT' ||
    native === 'SQLITE_NOTADB' ||
    /file is not a database|database disk image is malformed|malformed database schema/i.test(text)
  )
    return 'sqlite_corrupt';
  if (native === 'SQLITE_BUSY' || /database is locked/i.test(text))
    return context === 'open' ? 'sqlite_owner_locked' : 'sqlite_query_failed';
  return 'sqlite_query_failed';
}
