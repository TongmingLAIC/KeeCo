import {
  applyDomainMigrations,
  createTableSql,
  defineTable,
  type SqliteDriverPort
} from '@keeco/storage/driver';

const initialTimings = defineTable({
  name: 'monitor_run_timings',
  columns: {
    id: { type: 'text', primaryKey: true },
    run_id: { type: 'text' },
    phase: { type: 'text' },
    started_at: { type: 'timestamp' },
    elapsed_ms: { type: 'integer' },
    error_code: { type: 'text', nullable: true }
  },
  indexes: [{ name: 'monitor_run_timings_lookup', columns: ['run_id', 'started_at', 'id'] }]
});

export const monitorRunTimingsTable = defineTable({
  ...initialTimings,
  columns: { ...initialTimings.columns, strategy_version: { type: 'text', nullable: true } }
});

export async function applyMonitorTimingSchema(
  database: Pick<SqliteDriverPort, 'query' | 'migrate'>
) {
  const domain = 'monitor-run-timings';
  const receipt = (
    await database.query(
      'SELECT checksum FROM keeco_domain_migrations WHERE domain=? AND version=1',
      [domain]
    )
  ).rows[0];
  // Both v1 schemas must pass the driver's original checksum check before converging.
  const hasStrategy =
    receipt?.checksum === '98751ff28781f36420c614ce99259122801e1e55b95557c8b5e113113bed8b1c';
  const ddl = createTableSql(
    hasStrategy ? monitorRunTimingsTable : initialTimings,
    (column, name) => {
      if (name === 'run_id') return 'TEXT REFERENCES agent_runs(id) ON DELETE CASCADE';
      return column.type === 'integer' ? 'INTEGER' : 'TEXT';
    }
  );
  await applyDomainMigrations(database, domain, [
    { version: 1, statements: ddl.map((sql) => ({ sql })) },
    {
      version: 2,
      statements: [
        {
          sql: hasStrategy
            ? 'SELECT strategy_version FROM monitor_run_timings LIMIT 0'
            : 'ALTER TABLE monitor_run_timings ADD COLUMN strategy_version TEXT'
        }
      ]
    }
  ]);
}

/**
 * The messages and tool declarations of a run's model inputs, stored once per content.
 * Successive inputs of one run repeat almost all of them.
 */
export const modelInputPartsTable = defineTable({
  name: 'agent_model_input_parts',
  columns: {
    run_id: { type: 'text' },
    digest: { type: 'text' },
    content: { type: 'text' }
  },
  indexes: [
    { name: 'agent_model_input_parts_content', columns: ['run_id', 'digest'], unique: true }
  ]
});

const jsonScalar = (path: string) =>
  `CASE WHEN json_valid(intent) THEN CAST(json_extract(intent, '${path}') AS TEXT) END`;

/** The correlation columns PostgreSQL 0975 derives, in the database the run store owns. */
const CORRELATION_REQUEST_COLUMNS_SQL = `
ALTER TABLE agent_call_correlations ADD COLUMN request_purpose TEXT
  GENERATED ALWAYS AS (${jsonScalar('$.request.purpose')}) VIRTUAL;
ALTER TABLE agent_call_correlations ADD COLUMN boundary_version TEXT
  GENERATED ALWAYS AS (${jsonScalar('$.request.boundary.version')}) VIRTUAL;
`;

export async function applyRunLedgerSchema(
  database: Pick<SqliteDriverPort, 'query' | 'migrate'>
): Promise<void> {
  await applyDomainMigrations(database, 'run-ledger', [
    {
      version: 1,
      statements: [{ sql: CORRELATION_REQUEST_COLUMNS_SQL, script: true }]
    },
    {
      version: 2,
      statements: createTableSql(modelInputPartsTable, () => 'TEXT').map((sql) => ({ sql }))
    }
  ]);
  await applyDomainMigrations(database, 'run-unsettled-tools', [
    {
      version: 1,
      statements: [
        {
          sql: `CREATE INDEX agent_call_correlations_unsettled_tools
            ON agent_call_correlations (pin_capability, run_id)
            WHERE kind = 'tool' AND dispatch_state IN ('in-flight', 'external-unknown')`
        }
      ]
    }
  ]);
}
