import { createHash } from 'node:crypto';
import { readFile, readdir } from 'node:fs/promises';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import pg from 'pg';
export {
  SqliteDatabase,
  type StorageOperationMetric,
  type SqliteStatement,
  type SqliteResult,
  type SqliteValue,
  type SqliteBackupManifest
} from './sqlite.js';
export {
  PgDatabaseMonitor,
  SqliteDatabaseMonitor,
  type DatabaseMetric,
  type DatabaseMonitor
} from './database-monitor.js';
export {
  SqliteOwnerError,
  isSqliteOwnerErrorCode,
  classifySqliteFailure,
  type SqliteOwnerErrorCode
} from './sqlite-errors.js';
// Portable local SQLite driver port + conformance suite (E 批/EC-07 M1-M2):
// the platform seam a mobile/restricted-device host implements over its
// native SQLite binding — Node worker transport stays the desktop authority.
export {
  assertSqliteDriverShape,
  type SqliteDriverPort,
  type SqliteDriverResult,
  type SqliteDriverTransaction,
  type SqliteDriverStatement,
  type SqliteDriverValue,
  type SqliteMigrationOptions
} from './driver.js';
export {
  StorageEngineError,
  createTableSql,
  defineTable,
  ownsExecution,
  schemaMismatches,
  sqliteCommitFence,
  sqliteEngine,
  sqliteLeaseFence,
  type ColumnDefinition,
  type ColumnType,
  type CommitCheck,
  type CommitCheckScope,
  type CommitFence,
  type CommitLease,
  type CoordinateAttempt,
  type EngineAsyncContext,
  type EngineColumn,
  type EngineIndex,
  type EngineResult,
  type EngineStatement,
  type EngineValue,
  type GuardStatement,
  type LeaseFence,
  type IndexDefinition,
  type StorageEngine,
  type StorageTransaction,
  type TableDefinition
} from './engine.js';
export {
  storageEngineConformanceChecks,
  type StorageEngineConformanceCheck
} from './engine-conformance.js';
export {
  numberedParameters,
  postgresCommitFence,
  postgresEngine,
  postgresIsolatedEngine,
  postgresTransactionEngine
} from './engine-postgres.js';
export {
  sqliteDriverConformanceChecks,
  type SqliteDriverConformanceCheck,
  type SqliteDriverFactory,
  type SqliteDriverHandle
} from './driver-conformance.js';
export {
  resolvePersonalDataRoot,
  ensurePersonalDataLayout,
  measurePersonalDataCapacity,
  resolvePersonalDiskPolicyLimits,
  computePersonalDiskMinFreeBytes,
  classifyPersonalDiskCapacity,
  computePersonalDiskWriteReservationBytes,
  applyPersonalDiskWriteReservation,
  PERSONAL_DISK_POLICY_MIN_FREE_FLOOR_BYTES,
  PERSONAL_DISK_POLICY_MIN_FREE_CEILING_BYTES,
  PERSONAL_DISK_POLICY_CRITICAL_FLOOR_BYTES,
  PERSONAL_DISK_POLICY_WRITE_RESERVATION_MAX_BYTES,
  PERSONAL_DISK_POLICY_DEFAULT_LIMITS,
  type PersonalDataLayout,
  type PersonalDataCapacity,
  type PersonalDiskTier,
  type PersonalDiskPolicyLimits,
  type PersonalDiskPolicyInput,
  type PersonalDiskClassification
} from './dataroot.js';
// Default project workspace root ladder (feat/project-default-workspace).
export {
  selectWorkspaceRoot,
  resolveWorkspaceMinFreeBytes,
  nodeStatFs,
  WORKSPACE_ROOT_DIR_NAME,
  WORKSPACE_FALLBACK_DIR_NAME,
  WORKSPACE_MIN_FREE_DEFAULT_BYTES,
  type StatFsPort,
  type WorkspaceRootSource,
  type WorkspaceRootResolution,
  type WorkspaceVolumeStats
} from './workspace-root.js';
import type { DatabaseConfig } from '@keeco/config';
import { bindExecutionScope } from './engine-postgres.js';

export {
  acquireRuntimeAdmission,
  assertTrialEntrypoint,
  assertTrialSchema,
  RuntimeAdmissionError
} from './runtime-admission.js';

export function createPool(
  config: DatabaseConfig,
  onError: (error?: Error) => void,
  executionScope?: string
): pg.Pool {
  if (executionScope !== undefined && !/^[a-zA-Z0-9._:-]{1,200}$/.test(executionScope))
    throw new Error('Invalid logical execution authority');
  const pool = new pg.Pool({
    connectionString: config.connectionString,
    max: config.maxConnections,
    // Remote databases (e.g. over a VPN) need room for DNS + TCP + auth when a
    // cold connection is established; 2s timed out against the real target.
    connectionTimeoutMillis: 5000,
    idleTimeoutMillis: 30000,
    statement_timeout: 5000,
    application_name: 'keeco',
    // Every table we manage lives in the configured schema, so unqualified SQL
    // never resolves into a co-tenant's tables in a shared database.
    options: `-c search_path=${config.schema}${executionScope ? ` -c keeco.execution_scope=${executionScope}` : ''}`,
    // pg lets URI startup options replace Pool.options. Inspect the server's
    // effective path before checkout, preserving explicit primary-first archive
    // paths and refusing a fallback to another schema. pg parses the DSN itself.
    ...(config.connectionString.includes('?')
      ? {
          onConnect: async (client) => {
            await client.query(
              `SELECT pg_catalog.set_config('search_path',
                        CASE WHEN source = 'client' AND
                          (pg_catalog.lower(pg_catalog.btrim(pg_catalog.split_part(setting, ',', 1))) = $1
                           OR pg_catalog.btrim(pg_catalog.split_part(setting, ',', 1)) = '"' || $1 || '"')
                          THEN setting ELSE $1 END, false),
                      CASE WHEN $2::text IS NOT NULL THEN
                        pg_catalog.set_config('keeco.execution_scope', $2, false) END
                 FROM pg_catalog.pg_settings WHERE name = 'search_path'`,
              [config.schema, executionScope ?? null]
            );
          }
        }
      : {})
  });
  // pg-pool owns the error listener only while a client is idle. It removes
  // that listener while the client is checked out, so a socket failure during
  // a manual transaction rejects the query AND emits an otherwise-unhandled
  // Client `error` event. Keep one listener for the physical client's entire
  // lifetime; the transaction still receives the rejection and releases the
  // now-unqueryable client, while the process remains alive to recover.
  pool.on('connect', (client) => {
    client.on('error', onError);
    bindExecutionScope(client, executionScope ?? null);
  });
  pool.on('error', onError);
  bindExecutionScope(pool, executionScope ?? null);
  return pool;
}

const requiredSessionColumns = [
  'sessions.title_source',
  'session_memory.session_id',
  'session_memory.tenant_id',
  'session_memory.text',
  'session_memory.revision',
  'session_memory.updated_at',
  ...[
    'sessions',
    'agent_runs',
    'workflow_executions',
    'automation_tasks',
    'automation_runs',
    'channel_outbound_messages',
    'channel_run_completion_routes',
    'session_delivery_manifests',
    'surface_action_executions',
    'session_goals',
    'session_delegations'
  ].map((table) => table + '.execution_scope')
];

export async function databaseStatus(
  pool: pg.Pool,
  schema: string = 'keeco'
): Promise<'ready' | 'unavailable' | 'migration-required'> {
  try {
    const objects = await pool.query<{ metadata: boolean; ledger: boolean; sessions: boolean }>(
      'SELECT to_regclass($1) IS NOT NULL AS metadata, to_regclass($2) IS NOT NULL AS ledger, to_regclass($3) IS NOT NULL AS sessions',
      [`${schema}.keeco_metadata`, `${schema}.keeco_schema_migrations`, `${schema}.sessions`]
    );
    if (!objects.rows[0]?.metadata || !objects.rows[0].ledger || !objects.rows[0].sessions)
      return 'migration-required';
    const expected = await releaseMigrations();
    const applied = await pool.query<{ name: string; checksum: string }>(
      `SELECT name, checksum FROM ${quoteSchema(schema)}.keeco_schema_migrations`
    );
    const required = new Map(expected.map((row) => [row.name, row]));
    const present = new Set<string>();
    for (const row of applied.rows) {
      const migration = required.get(currentMigrationName(row.name));
      if (!migration || !matchesMigration(migration, row.checksum)) return 'migration-required';
      present.add(migration.name);
    }
    if (!required.size || present.size !== required.size) return 'migration-required';
    const columns = await pool.query<{ present: number }>(
      `SELECT count(*)::int AS present FROM information_schema.columns
       WHERE table_schema=$1 AND table_name || '.' || column_name = ANY($2::text[])`,
      [schema, requiredSessionColumns]
    );
    return columns.rows[0]?.present === requiredSessionColumns.length
      ? 'ready'
      : 'migration-required';
  } catch {
    return 'unavailable';
  }
}

let migrationManifest: Promise<{ name: string; checksum: string }[]> | undefined;
// Files that hosts applied under another number. The ledger keeps the name each
// host recorded; the sequence runs the migration once, under its current name.
const legacyMigrationAliases = new Map([
  ['1118_approval_argument_json.sql', '1146_approval_argument_json.sql'],
  ['1128_approval_argument_json.sql', '1146_approval_argument_json.sql'],
  ['1135_approval_argument_json.sql', '1146_approval_argument_json.sql'],
  ['1129_enterprise_resource_grants.sql', '1128_enterprise_resource_grants.sql'],
  ['1132_enterprise_resource_grants.sql', '1128_enterprise_resource_grants.sql'],
  ['1133_enterprise_resource_requests.sql', '1129_enterprise_resource_requests.sql'],
  ['1130_knowledge_linkee_delivery.sql', '1136_knowledge_linkee_delivery.sql'],
  ['1134_knowledge_linkee_delivery.sql', '1136_knowledge_linkee_delivery.sql']
]);
// Hosts hold these in either order relative to their neighbours. Each changes
// only objects that no neighbouring migration touches.
const reorderedMigrations = new Set([
  '1118_usage_rollup_zero_rows.sql',
  '1136_knowledge_linkee_delivery.sql',
  '1146_approval_argument_json.sql'
]);
// Shipped texts of files that later became repeatable. Both build the same schema.
const shippedMigrationChecksums = new Map([
  [
    '0262_session_question_sources.sql',
    [
      '1b37d75fc6934233dda04614ca913a498b9bed83922d61ed81beec4720f6e0d7',
      '43957233fc5b7fc1aabdd2a39b01c1f1b226cbfa896c20e366121e00a91703b4'
    ]
  ],
  [
    '0293_session_goal_attention.sql',
    ['7570e846c8a29c58a556a879a6a3209be23ca68cf0fcf5b56e30d69c9624e7bb']
  ],
  [
    '0294_session_goal_completion.sql',
    ['763b7144cf06411bd02a945a86b73b50360fc4f2905919e0f737e16bf1ab4287']
  ],
  [
    '0314_session_import_origin.sql',
    ['2ec412e903915e2da4798c1fed41579461d85ee508b9a1acd98ca1ccec5967ed']
  ],
  [
    '0319_peer_session_grants.sql',
    ['d45a62ac4115a414cd8c87989b2ff016f86e95c77ef4dbd87f58801ddefe6507']
  ],
  [
    '0389_session_agent_draft_targets.sql',
    ['ea61f035f45747e8ce28fb2077678047275fb810f936187d9a3254acef44390b']
  ]
]);

const currentMigrationName = (name: string) => legacyMigrationAliases.get(name) ?? name;
const matchesMigration = (migration: { name: string; checksum: string }, applied?: string) =>
  applied === migration.checksum ||
  (applied !== undefined &&
    shippedMigrationChecksums.get(migration.name)?.includes(applied) === true);

function releaseMigrations() {
  return (migrationManifest ??= (async () => {
    const directory = fileURLToPath(new URL('../../../migrations/', import.meta.url));
    const names = (await readdir(directory))
      .filter((name) => /^\d{4}_[a-z0-9_]+\.sql$/.test(name))
      .sort();
    return Promise.all(
      names
        .filter((name) => !legacyMigrationAliases.has(name))
        .map(async (name) => ({
          name,
          checksum: createHash('sha256')
            .update(await readFile(join(directory, name)))
            .digest('hex')
        }))
    );
  })());
}

/** Check before mounting writers, not only when a readiness probe eventually arrives. */
export async function assertReleaseSchema(config: DatabaseConfig): Promise<void> {
  const pool = createPool(config, () => {});
  try {
    if ((await databaseStatus(pool, config.schema)) !== 'ready')
      throw new Error(
        'Database is incompatible with this release; apply its complete migration manifest before startup'
      );
  } finally {
    await pool.end();
  }
}

export async function releaseIdentity(): Promise<string> {
  try {
    const value: unknown = JSON.parse(
      await readFile(new URL('../../../release-manifest.json', import.meta.url), 'utf8')
    );
    if (
      typeof value === 'object' &&
      value !== null &&
      'release' in value &&
      typeof value.release === 'string' &&
      /^[a-zA-Z0-9._:-]{1,160}$/.test(value.release)
    )
      return value.release;
  } catch {
    /* Source checkouts identify themselves explicitly as development. */
  }
  return 'development';
}

function quoteSchema(schema: string): string {
  if (!/^[a-z_][a-z0-9_]{0,62}$/.test(schema)) throw new Error('Invalid database schema name');
  return `"${schema}"`;
}

/**
 * Forward-only migrations, serialized per target schema and committed as one
 * transaction. Creates the schema when missing.
 */
export async function migrate(
  pool: pg.Pool,
  directory: string,
  schema: string = 'keeco',
  options: {
    allowUuidV7DataRewrite?: boolean;
    /** P09/0154: physical runtime-identity renames rewrite control rows and break old binaries' SQL — require the explicit cutover flag. */
    allowRuntimeIdentityRename?: boolean;
    throughVersion?: string;
  } = {}
): Promise<string[]> {
  const names = (await readdir(directory))
    .filter((name) => /^\d{4}_[a-z0-9_]+\.sql$/.test(name))
    .sort();
  if (!names.length) throw new Error('No migration files found');
  // Both 0383 migrations shipped independently. Their full names and checksums
  // identify them in the ledger, including hosts that applied just one of them.
  const parallel0383 = new Map([
    [
      '0383_mcp_approval_protocol_version.sql',
      'f4faa85eb2787d9dabdce2f803374047913c702854a69a31a706a5402d317b6a'
    ],
    [
      '0383_personal_todo_details.sql',
      'ebdc7f0eef4aa0701ade0116ad859803b27ae44888253e6b974e75b4780c915b'
    ]
  ]);
  const allMigrations = await Promise.all(
    names.map(async (name) => {
      const sql = await readFile(join(directory, name), 'utf8');
      return { name, sql, checksum: createHash('sha256').update(sql).digest('hex') };
    })
  );
  const allByName = new Map(allMigrations.map((migration) => [migration.name, migration]));
  const activeMigrationAliases = new Map(
    [...legacyMigrationAliases].filter(
      ([legacyName, currentName]) => allByName.has(legacyName) && allByName.has(currentName)
    )
  );
  for (const [legacyName, currentName] of activeMigrationAliases) {
    const legacy = allByName.get(legacyName);
    const current = allByName.get(currentName);
    if (!legacy || !current || legacy.checksum !== current.checksum)
      throw new Error(`Migration compatibility copy differs: ${legacyName}`);
  }
  const migrations = allMigrations.filter(({ name }) => !activeMigrationAliases.has(name));
  const shipped0383 = (migration: { name: string; checksum: string }) =>
    parallel0383.get(migration.name) === migration.checksum;
  for (const [i, current] of migrations.entries()) {
    const previous = migrations[i - 1];
    if (
      previous &&
      previous.name.slice(0, 4) === current.name.slice(0, 4) &&
      !(shipped0383(previous) && shipped0383(current))
    )
      throw new Error('Duplicate migration version');
  }
  const throughVersion = options.throughVersion;
  if (
    throughVersion !== undefined &&
    (!/^\d{4}$/.test(throughVersion) ||
      !allMigrations.some(({ name }) => name.startsWith(`${throughVersion}_`)))
  )
    throw new Error('Migration throughVersion must name an existing four-digit version');
  const aliasesThroughVersion = new Set(
    throughVersion === undefined
      ? []
      : [...activeMigrationAliases]
          .filter(([legacyName]) => legacyName.slice(0, 4) <= throughVersion)
          .map(([, currentName]) => currentName)
  );
  const selected =
    throughVersion === undefined
      ? migrations
      : migrations.filter(
          ({ name }) => name.slice(0, 4) <= throughVersion || aliasesThroughVersion.has(name)
        );
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    // Migration ownership is per schema, like the ledger and managed tables.
    // Independent installations must not exhaust their query deadline waiting
    // for an unrelated schema's migration chain.
    await client.query("SELECT pg_advisory_xact_lock(hashtext('keeco:migrations'), hashtext($1))", [
      schema
    ]);
    try {
      await client.query(`CREATE SCHEMA IF NOT EXISTS ${quoteSchema(schema)}`);
    } catch (error) {
      throw new Error(
        `Cannot ensure schema "${schema}" on the target database. When reusing an ` +
          'existing database whose user lacks CREATE privilege, ask its administrator ' +
          `to run CREATE SCHEMA ${quoteSchema(schema)} once. ` +
          `Underlying cause: ${error instanceof Error ? error.message : 'unknown'}`,
        { cause: error }
      );
    }
    // Runtime connections may also search an archive. Unqualified migration
    // statements must never fall back to tables in that schema.
    await client.query(`SET LOCAL search_path TO ${quoteSchema(schema)}`);
    await client.query(`CREATE TABLE IF NOT EXISTS keeco_schema_migrations (
      name text PRIMARY KEY, checksum text NOT NULL, applied_at timestamptz NOT NULL DEFAULT now()
    )`);
    const applied = await client.query<{ name: string; checksum: string }>(
      'SELECT name, checksum FROM keeco_schema_migrations ORDER BY name'
    );
    const byName = new Map(migrations.map((m) => [m.name, m]));
    for (const row of applied.rows) {
      const migration = byName.get(currentMigrationName(row.name));
      if (!migration || !matchesMigration(migration, row.checksum))
        throw new Error(`Applied migration differs or is missing: ${row.name}`);
    }
    const existing = new Set(applied.rows.map((row) => currentMigrationName(row.name)));
    // Reviewed additive hotfixes may ship before an unrelated pending branch.
    // Their checksums are still mandatory; they do not advance the sequential
    // migration frontier. Only use this marker for independent additive DDL.
    const independent = (name: string) =>
      reorderedMigrations.has(name) ||
      byName.get(name)?.sql.startsWith('-- keeco-independent-migration\n') === true;
    const sequence = [...existing].filter((name) => !reorderedMigrations.has(name)).sort();
    const lastApplied = sequence.filter((name) => !independent(name)).at(-1);
    const head = sequence.at(-1);
    if (throughVersion !== undefined && head && head.slice(0, 4) > throughVersion)
      throw new Error('Migration head is newer than the requested throughVersion');
    // The UUID v7 numeric-PK migrations rewrite existing rows. Never let an
    // ordinary migration invocation do that on an established schema before
    // the all-domain cutover has a verified backup and stopped writers.
    if (
      existing.size > 0 &&
      !options.allowUuidV7DataRewrite &&
      selected.some(
        ({ name }) => (name.startsWith('0113_') || name.startsWith('0114_')) && !existing.has(name)
      )
    ) {
      throw new Error(
        'UUID v7 data rewrite requires an explicit, verified all-domain cutover; ordinary db migrate is blocked'
      );
    }
    // P09/0154 renames the runtime identity columns and rewrites bridged
    // control rows: every still-running old binary fails closed on the missing
    // old names, so the same cutover rule applies — stopped writers, verified
    // backup, explicit flag. Fresh schemas (existing.size === 0) apply freely,
    // which is what every test harness and new deployment does.
    if (
      existing.size > 0 &&
      !options.allowRuntimeIdentityRename &&
      selected.some(({ name }) => name.startsWith('0154_') && !existing.has(name))
    ) {
      throw new Error(
        'Runtime identity rename (0154) requires an explicit cutover with stopped writers and a verified backup; ordinary db migrate is blocked (db migrate --through 0153 applies the safe prefix)'
      );
    }
    const executed: string[] = [];
    for (const migration of selected) {
      if (existing.has(migration.name)) continue;
      if (
        lastApplied &&
        migration.name < lastApplied &&
        !independent(migration.name) &&
        !shipped0383(migration)
      )
        throw new Error('Cannot insert a historical migration');
      // Historical migrations 0030–0036 include their own transaction envelope.
      // Execute the body inside our transaction so COMMIT cannot release the
      // advisory lock before the ledger records the migration. Hash the original file.
      const sql = migration.sql.replace(
        /^(?:\s*--[^\n]*\n)*\s*BEGIN;\s*([\s\S]*?)\s*COMMIT;\s*$/i,
        '$1'
      );
      await client.query(sql);
      await client.query('INSERT INTO keeco_schema_migrations(name, checksum) VALUES ($1, $2)', [
        migration.name,
        migration.checksum
      ]);
      executed.push(migration.name);
    }
    await client.query('COMMIT');
    return executed;
  } catch (error) {
    await client.query('ROLLBACK');
    throw error;
  } finally {
    client.release();
  }
}

// Object storage plane: the ObjectStore port (byte storage behind a narrow
// key-value surface) with an in-memory store for tests and an S3-compatible
// client (RustFS / Alibaba OSS) over plain fetch + in-repo SigV4 — KeeCo
// adds no SDKs.
export {
  ObjectStoreError,
  InMemoryObjectStore,
  assertStoreKey,
  type ObjectStore
} from './object-store.js';
export {
  S3ObjectStore,
  signRequestV4,
  signingKey,
  uriEncode,
  encodeKeyPath,
  type S3StoreConfig,
  type SigV4Credentials,
  type SigV4Request,
  type SigV4Signature
} from './s3-store.js';
export {
  PgFairScheduler,
  SqliteFairScheduler,
  awaitScheduling,
  SchedulingCapacityError
} from './fair-scheduler.js';
export type { FairScheduler, SchedulingRequest } from './fair-scheduler.js';

export { assertPersistentMountLimits, type PersistentMountLimit } from './persistent-mounts.js';

export {
  checkPgCommit,
  pgExecutor,
  pgSnapshot,
  pgTransaction,
  withPgCommitCheck,
  pgCoordinatedTransaction,
  pgResourceResult,
  requirePgResourceResult,
  pgResourceMutation
} from './pg-transaction.js';

export { FsObjectStore } from './fs-object-store.js';
export { syncDirectory } from './durable-fs.js';
