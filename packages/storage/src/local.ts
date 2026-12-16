/**
 * Local persistence closure: everything a desktop-lite host needs from
 * storage WITHOUT the PostgreSQL dependency graph.
 *
 * This barrel imports only pg-free modules (sqlite.ts, fair-scheduler.ts,
 * object-store.ts, persistent-mounts.ts). It deliberately does not re-export
 * the PG/S3 surfaces from ./index.js — local assemblies (apps/desktop) must
 * not be able to reach them transitively (acceptance L20/H22). Mobile hosts
 * implement the same domain ports over their own storage.
 */

export {
  SqliteDatabase,
  type StorageOperationMetric,
  type SqliteStatement,
  type SqliteResult,
  type SqliteValue,
  type SqliteBackupManifest
} from './sqlite.js';
export {
  SqliteOwnerError,
  isSqliteOwnerErrorCode,
  classifySqliteFailure
} from './sqlite-errors.js';
export type { SqliteOwnerErrorCode } from './sqlite-errors.js';

export {
  SqliteFairScheduler,
  SchedulingCapacityError,
  awaitScheduling,
  type SchedulingRequest,
  type FairScheduler
} from './fair-scheduler.js';

export {
  ObjectStoreError,
  assertStoreKey,
  InMemoryObjectStore,
  type ObjectStore
} from './object-store.js';

export { assertPersistentMountLimits, type PersistentMountLimit } from './persistent-mounts.js';

export {
  resolvePersonalDataRoot,
  ensurePersonalDataLayout,
  measurePersonalDataCapacity,
  PERSONAL_DATA_CAPACITY_WARN_RATIO,
  PERSONAL_DATA_CAPACITY_WARN_BYTES,
  type PersonalDataLayout,
  type PersonalDataCapacity
} from './dataroot.js';

export { FsObjectStore } from './fs-object-store.js';
export { syncDirectory } from './durable-fs.js';
