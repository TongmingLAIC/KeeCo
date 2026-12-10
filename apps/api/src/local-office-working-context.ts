import type { RunStore } from '@keeco/agent-runtime';
import type { DocumentConsumerGuard } from '@keeco/document';
import type { SqliteDatabase } from '@keeco/storage';
import { applyDomainMigrations, sqliteCommitFence, sqliteEngine } from '@keeco/storage/driver';
import {
  createOfficeWorkingResourceContributor,
  officeWorkingResourceSource,
  type OfficeWorkingPorts,
  type SessionEvidenceReader
} from '@keeco/execution-plane';
import { createSqliteOfficeUseAuthorizer } from '@keeco/plugins/documents';

/**
 * The receipt columns PostgreSQL 1030 derives. `input` and `output` hold the
 * call's arguments and its result; `value` is the path of the committed result.
 */
function officeReceiptColumns(
  table: string,
  input: string,
  operation: string,
  argument: string,
  output: string,
  value: string,
  outcome = ''
) {
  const op = `json_extract(${input}, '${operation}')`;
  const result = (key: string) => `json_extract(${output}, '${value}.${key}')`;
  const type = (key: string) => `json_type(${output}, '${value}.${key}')`;
  return `
ALTER TABLE ${table} ADD COLUMN office_operation TEXT GENERATED ALWAYS AS (
  CASE WHEN json_valid(${input}) THEN CASE WHEN json_type(${input}, '${operation}') = 'text'
    THEN ${op} END END) VIRTUAL;
ALTER TABLE ${table} ADD COLUMN office_document_id TEXT GENERATED ALWAYS AS (
  CASE WHEN json_valid(${input}) AND json_valid(${output}) THEN CASE WHEN ${outcome}
    json_type(${output}, '${value}') = 'object'
    AND ${type('documentId')} = 'text' AND ${result('documentId')} <> ''
    AND json_type(${input}, '${operation}') = 'text'
    AND ${op} IN ('create', 'inspect', 'transact', 'compose')
    AND (${op} = 'create' OR (json_type(${input}, '${argument}') = 'text'
      AND json_extract(${input}, '${argument}') = ${result('documentId')}))
    AND ${type('proposalId')} IS NULL AND ${type('candidate')} IS NULL
    AND ${type('reviewScopes')} IS NULL AND ${type('status')} IS NULL
  THEN ${result('documentId')} END END) VIRTUAL;
ALTER TABLE ${table} ADD COLUMN office_version INTEGER GENERATED ALWAYS AS (
  CASE WHEN json_valid(${output}) THEN CASE WHEN ${type('version')} IN ('integer', 'real')
    AND ${result('version')} BETWEEN 1 AND 9007199254740991
    AND ${result('version')} = CAST(${result('version')} AS INTEGER)
  THEN CAST(${result('version')} AS INTEGER) END END) VIRTUAL;
ALTER TABLE ${table} ADD COLUMN office_digest TEXT GENERATED ALWAYS AS (
  CASE WHEN json_valid(${output}) THEN CASE WHEN ${type('digest')} = 'text'
    AND length(${result('digest')}) = 64 AND ${result('digest')} NOT GLOB '*[^a-fA-F0-9]*'
  THEN ${result('digest')} END END) VIRTUAL;
`;
}

const OFFICE_RECEIPT_COLUMNS_SQL =
  officeReceiptColumns(
    'agent_calls',
    'input',
    '$.operation',
    '$.arguments.documentId',
    'result',
    '$'
  ) +
  officeReceiptColumns(
    'agent_call_correlations',
    'intent',
    '$.arguments.operation',
    '$.arguments.arguments.documentId',
    'receipt',
    '$.result.value',
    `json_type(receipt, '$.outcome') = 'text' AND json_extract(receipt, '$.outcome') = 'succeeded'
    AND COALESCE(json_type(receipt, '$.result.isError'), 'null') IN ('null', 'false') AND`
  );

async function localOffice(
  db: SqliteDatabase,
  documentAccess: DocumentConsumerGuard
): Promise<OfficeWorkingPorts> {
  await applyDomainMigrations(db, 'office-working-receipts', [
    { version: 1, statements: [{ sql: OFFICE_RECEIPT_COLUMNS_SQL, script: true }] }
  ]);
  return {
    authorize: createSqliteOfficeUseAuthorizer(db),
    access: documentAccess,
    fence: sqliteCommitFence(db),
    consume: (task) => db.withReadConsumerGuard(task)
  };
}

export async function localOfficeWorkingResourceSource(
  db: SqliteDatabase,
  documentAccess: DocumentConsumerGuard
) {
  return officeWorkingResourceSource(sqliteEngine(db), await localOffice(db, documentAccess));
}

export async function createLocalOfficeWorkingResourceContributor(options: {
  db: SqliteDatabase;
  runs: Parameters<typeof createOfficeWorkingResourceContributor>[1] &
    Pick<RunStore, 'getHistorySource'>;
  documents: Parameters<typeof createOfficeWorkingResourceContributor>[2];
  documentAccess: DocumentConsumerGuard;
  history: SessionEvidenceReader;
}) {
  return createOfficeWorkingResourceContributor(
    sqliteEngine(options.db),
    options.runs,
    options.documents,
    await localOffice(options.db, options.documentAccess),
    options.history
  );
}
