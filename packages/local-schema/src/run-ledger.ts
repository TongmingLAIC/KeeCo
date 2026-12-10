import { applyDomainMigrations, type SqliteDriverPort } from '@keeco/storage/driver';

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
    }
  ]);
}
