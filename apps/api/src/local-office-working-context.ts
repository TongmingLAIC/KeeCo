import type { RunStore } from '@keeco/agent-runtime';
import { sha256Hex } from '@keeco/contracts/sha256';
import type { DocumentConsumerGuard } from '@keeco/document';
import { SqliteOwnerError, type SqliteDatabase } from '@keeco/storage';
import { applyDomainMigrations, sqliteCommitFence, sqliteEngine } from '@keeco/storage/driver';
import {
  createOfficeWorkingResourceContributor,
  officeWorkingResourceSource,
  type OfficeWorkingPorts,
  type SessionEvidenceReader
} from '@keeco/execution-plane';
import { officeUseAuthorizer } from '@keeco/plugins/composition/libraries/documents/session-authority';

const initialOperations = "'create', 'inspect', 'transact', 'compose'";
const writingOperations =
  initialOperations + ", 'startgeneration', 'updateoutline', 'generatepage'";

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
  replacementOperations: string | undefined,
  outcome = ''
) {
  const op = `json_extract(${input}, '${operation}')`;
  const result = (key: string) => `json_extract(${output}, '${value}.${key}')`;
  const type = (key: string) => `json_type(${output}, '${value}.${key}')`;
  const operations = replacementOperations ?? initialOperations;
  const documentId = `ALTER TABLE ${table} ADD COLUMN office_document_id TEXT GENERATED ALWAYS AS (
  CASE WHEN json_valid(${input}) AND json_valid(${output}) THEN CASE WHEN ${outcome}
    json_type(${output}, '${value}') = 'object'
    AND ${type('documentId')} = 'text' AND ${result('documentId')} <> ''
    AND json_type(${input}, '${operation}') = 'text'
    AND ${op} IN (${operations})
    AND (${op} = 'create' OR (json_type(${input}, '${argument}') = 'text'
      AND json_extract(${input}, '${argument}') = ${result('documentId')}))
    AND ${type('proposalId')} IS NULL AND ${type('candidate')} IS NULL
    AND ${type('reviewScopes')} IS NULL AND ${type('status')} IS NULL
  THEN ${result('documentId')} END END) VIRTUAL;`;
  if (replacementOperations)
    return `ALTER TABLE ${table} DROP COLUMN office_document_id;
${documentId}
`;
  return `
ALTER TABLE ${table} ADD COLUMN office_operation TEXT GENERATED ALWAYS AS (
  CASE WHEN json_valid(${input}) THEN CASE WHEN json_type(${input}, '${operation}') = 'text'
    THEN ${op} END END) VIRTUAL;
${documentId}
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

const correlationSucceeded = `json_type(receipt, '$.outcome') = 'text' AND json_extract(receipt, '$.outcome') = 'succeeded'
    AND COALESCE(json_type(receipt, '$.result.isError'), 'null') IN ('null', 'false') AND`;

const receiptColumns = (replacementOperations?: string) =>
  officeReceiptColumns(
    'agent_calls',
    'input',
    '$.operation',
    '$.arguments.documentId',
    'result',
    '$',
    replacementOperations
  ) +
  officeReceiptColumns(
    'agent_call_correlations',
    'intent',
    '$.arguments.operation',
    '$.arguments.arguments.documentId',
    'receipt',
    '$.result.value',
    replacementOperations,
    correlationSucceeded
  );

/** Office operations are recorded either as `office.<operation>` or inside an `office.use` envelope. */
const recordedToolColumns = (
  [
    [
      'agent_calls',
      'capability_id',
      'input',
      '$.operation',
      '$.arguments.documentId',
      'result',
      '$',
      ''
    ],
    [
      'agent_call_correlations',
      'provider_or_tool',
      'intent',
      '$.arguments.operation',
      '$.arguments.arguments.documentId',
      'receipt',
      '$.result.value',
      correlationSucceeded
    ]
  ] as const
)
  .map(([table, tool, input, operation, argument, output, value, outcome]) => {
    const recorded = `CASE WHEN ${tool} = 'office.use' THEN
      CASE WHEN json_type(${input}, '${operation}') = 'text' THEN json_extract(${input}, '${operation}') END
    WHEN substr(${tool}, 1, 7) = 'office.' THEN substr(${tool}, 8) END`;
    const result = (key: string) => `json_extract(${output}, '${value}.${key}')`;
    const type = (key: string) => `json_type(${output}, '${value}.${key}')`;
    return `ALTER TABLE ${table} DROP COLUMN office_document_id;
ALTER TABLE ${table} DROP COLUMN office_operation;
ALTER TABLE ${table} ADD COLUMN office_operation TEXT GENERATED ALWAYS AS (
  CASE WHEN json_valid(${input}) THEN ${recorded} END) VIRTUAL;
ALTER TABLE ${table} ADD COLUMN office_document_id TEXT GENERATED ALWAYS AS (
  CASE WHEN json_valid(${input}) AND json_valid(${output}) THEN CASE WHEN ${outcome}
    json_type(${output}, '${value}') = 'object'
    AND ${type('documentId')} = 'text' AND ${result('documentId')} <> ''
    AND ${recorded} IN (${writingOperations})
    AND (${recorded} = 'create' OR (json_type(${input}, '${argument}') = 'text'
      AND json_extract(${input}, '${argument}') = ${result('documentId')}))
    AND ${type('proposalId')} IS NULL AND ${type('candidate')} IS NULL
    AND ${type('reviewScopes')} IS NULL AND ${type('status')} IS NULL
  THEN ${result('documentId')} END END) VIRTUAL;
`;
  })
  .join('');

const writing = [{ sql: receiptColumns(writingOperations), script: true }];
const withHistory = [
  { sql: receiptColumns(writingOperations + ", 'applybrand', 'undo', 'redo'"), script: true }
];
const writingChecksum = sha256Hex(JSON.stringify(writing));
const historyChecksum = sha256Hex(JSON.stringify(withHistory));

async function localOffice(
  db: SqliteDatabase,
  documentAccess: DocumentConsumerGuard
): Promise<OfficeWorkingPorts> {
  const domain = 'office-working-receipts';
  const recorded = (
    await db.query('SELECT checksum FROM keeco_domain_migrations WHERE domain=? AND version=2', [
      domain
    ])
  ).rows[0];
  // Both v2 definitions exist on disk. Only the broader one needs its virtual columns replaced.
  const hasHistory = recorded?.checksum === historyChecksum;
  if (recorded && !hasHistory && recorded.checksum !== writingChecksum)
    throw new SqliteOwnerError('sqlite_migration_checksum_mismatch');
  await applyDomainMigrations(db, domain, [
    { version: 1, statements: [{ sql: receiptColumns(), script: true }] },
    { version: 2, statements: hasHistory ? withHistory : writing },
    { version: 3, statements: hasHistory ? writing : [] },
    { version: 4, statements: [{ sql: recordedToolColumns, script: true }] }
  ]);
  return {
    authorize: officeUseAuthorizer(sqliteEngine(db)),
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
