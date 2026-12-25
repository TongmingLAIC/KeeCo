import { nativeToolDispatchQuery } from '../native-tool-dispatch.js';
import { applyDomainMigrations, sqliteEngine } from '@keeco/storage/driver';
import type { SqliteDriverPort } from '@keeco/storage/driver';
import { SqlRunStore, type RunCompositionAdmission } from './sql-store.js';
import type { SessionLedger } from './session-ledger.js';
import {
  RUN_ACCOUNT_PINS_SCHEMA_SQL,
  RUN_CONNECTION_REQUEST_SCHEMA_SQL,
  RUN_CONNECTION_SCHEMA_SQL,
  RUN_CONNECTION_PROTOCOL_SCHEMA_SQL
} from './run-connection-schema.js';
import { businessOperationsSchema } from './business-operations.js';
import { callResourcesSchema } from './call-resources.js';
import type { RunStore } from './port.js';
import {
  RUN_EVIDENCE_COLUMNS_SQL,
  RUN_PRINCIPAL_COLUMNS_SQL,
  RUN_STORE_COLUMNS_SQL,
  RUN_STORE_SCHEMA_VERSION,
  runStoreMigrateStatements
} from './sqlite-schema.js';

/**
 * Structural owner-database face this store's instances require:
 * query/transaction/coordinate only (verified method-by-method — every other
 * SqliteDatabase member is unused below). The concrete Node transport
 * (`SqliteDatabase`) has private members and is therefore NOMINAL in TS, which
 * blocked structurally equivalent drivers from other hosts; accepting this Pick
 * instead lets a mobile/restricted-device composition root inject any
 * `SqliteDriverPort` implementation (A02's MobileSqliteDriver, the desktop
 * SqliteDatabase — both satisfy it structurally with zero call-site changes).
 */
export type SqliteStoreDatabase = Pick<
  SqliteDriverPort,
  'query' | 'transaction' | 'transact' | 'coordinate'
> &
  Partial<Pick<SqliteDriverPort, 'tryCoordinate' | 'commitChecks'>>;

/**
 * The schema-phase face: `SqliteRunStore.open()` migrates the agent-runtime
 * domain before constructing, so the factory additionally requires `migrate`.
 * Hosts that pre-apply schema at their composition root can construct
 * directly with {@link SqliteStoreDatabase} instead.
 */
export type SqliteStoreSchemaDatabase = SqliteStoreDatabase & Pick<SqliteDriverPort, 'migrate'>;

/** The run ledger on a personal host's SQLite owner file. */
export class SqliteRunStore extends SqlRunStore implements RunStore {
  constructor(
    database: SqliteStoreDatabase,
    composition?: RunCompositionAdmission,
    sessions?: SessionLedger
  ) {
    super(sqliteEngine(database), {
      composition,
      sessions,
      commitFence: {
        dispatch: (reference) => {
          const query = nativeToolDispatchQuery(reference, true);
          return { sql: query.sql, params: query.params };
        },
        before: (deadline) => ({
          sql: "SELECT 1 WHERE julianday('now') < julianday(?)",
          params: [deadline],
          expectRows: 1
        })
      }
    });
  }

  /** Create the store after ensuring this owner file carries the schema. */
  static async open(
    database: SqliteStoreSchemaDatabase,
    options: {
      composition?: RunCompositionAdmission;
      sessions?: SessionLedger;
    } = {}
  ): Promise<SqliteRunStore> {
    await database.coordinate('agent-runtime:initialize', async () => {
      await applyDomainMigrations(database, 'agent-runtime', [
        { version: RUN_STORE_SCHEMA_VERSION, statements: runStoreMigrateStatements() },
        { version: 2, statements: [{ sql: RUN_CONNECTION_SCHEMA_SQL, script: true }] },
        { version: 3, statements: [{ sql: RUN_CONNECTION_PROTOCOL_SCHEMA_SQL, script: true }] },
        { version: 4, statements: [{ sql: RUN_CONNECTION_REQUEST_SCHEMA_SQL, script: true }] },
        {
          version: 5,
          statements: [
            {
              sql: 'CREATE INDEX IF NOT EXISTS agent_runs_parent_idx ON agent_runs(parent_run_id) WHERE parent_run_id IS NOT NULL'
            }
          ]
        },
        {
          version: 6,
          statements: [
            {
              sql: "CREATE INDEX IF NOT EXISTS agent_runs_active_status_idx ON agent_runs(execution_scope, created_at, id) WHERE status IN ('pending', 'running', 'canceling')"
            }
          ]
        },
        {
          version: 7,
          statements: [{ sql: 'ALTER TABLE agent_run_tool_approvals ADD COLUMN explanation TEXT' }]
        },
        { version: 8, statements: [{ sql: RUN_EVIDENCE_COLUMNS_SQL, script: true }] },
        { version: 9, statements: [{ sql: RUN_PRINCIPAL_COLUMNS_SQL, script: true }] },
        { version: 10, statements: [{ sql: RUN_STORE_COLUMNS_SQL, script: true }] },
        {
          version: 11,
          statements: [
            {
              sql: 'CREATE INDEX IF NOT EXISTS agent_runs_closure_idx ON agent_runs(tenant_id, workspace_id, closure_digest)'
            }
          ]
        }
      ]);
      // A domain of its own: an earlier release still opens the run store.
      await applyDomainMigrations(database, 'agent-business-operations', [
        { version: 1, statements: businessOperationsSchema() }
      ]);
      await applyDomainMigrations(database, 'agent-call-resources', [
        { version: 1, statements: callResourcesSchema() }
      ]);
      await applyDomainMigrations(database, 'agent-run-account-pins', [
        { version: 1, statements: [{ sql: RUN_ACCOUNT_PINS_SCHEMA_SQL }] }
      ]);
    });
    return new SqliteRunStore(database, options.composition, options.sessions);
  }

  async installSessionAuthorityHandoffFence(
    migrations: Pick<SqliteDriverPort, 'migrate'>
  ): Promise<void> {
    await migrations.migrate(
      'run-session-authority-fence',
      1,
      ['INSERT', 'UPDATE'].map((operation) => ({
        sql: `CREATE TRIGGER agent_runs_session_authority_${operation.toLowerCase()} BEFORE ${operation} ON agent_runs
        WHEN NEW.session_id IS NOT NULL AND EXISTS(
          SELECT 1 FROM sync_handoffs h JOIN sync_handoff_local_owners o ON o.transfer_id=h.transfer_id
          WHERE h.resource_kind='session' AND h.resource_id=NEW.session_id AND o.tenant_id=NEW.tenant_id AND o.role='source'
          AND h.phase IN ('freezing','snapshot-ready','target-prepared','source-sealed','target-active','completed'))
        BEGIN SELECT RAISE(ABORT,'session_authority_frozen_or_sealed'); END`
      }))
    );
  }
}
