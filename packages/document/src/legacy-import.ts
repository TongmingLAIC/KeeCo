import { createHash } from 'node:crypto';
import type { Pool, PoolClient, QueryResultRow } from 'pg';

/** Historical Document authority copy; source tables are never written. */
export class LegacyDocumentImportError extends Error {
  constructor(
    readonly code: string,
    message: string
  ) {
    super(message);
    this.name = 'LegacyDocumentImportError';
  }
}

export interface LegacyDocumentImportOptions {
  readonly sourceSchema: string;
  readonly targetSchema: string;
  readonly mode?: 'dry-run' | 'apply';
  readonly planDigest?: string;
}

type TableName = 'document_revisions' | 'document_proposals' | 'document_receipts';
type Counts = Record<TableName, number>;

export interface LegacyDocumentImportReport {
  readonly mode: 'dry-run' | 'apply';
  readonly sourceSchema: string;
  readonly targetSchema: string;
  readonly planDigest: string;
  readonly capturedAt: string;
  readonly source: Counts;
  readonly alreadyPresent: Counts;
  readonly written: Counts;
  readonly verified: Counts;
  readonly duplicateOwnerRows: number;
}

const TABLES: readonly TableName[] = [
  'document_revisions',
  'document_proposals',
  'document_receipts'
];
const IDENT = /^[a-z_][a-z0-9_]{0,62}$/;
const VERSION = 'document-history/v1';

function schemaIdent(value: string, role: 'source' | 'target'): string {
  if (!IDENT.test(value)) {
    throw new LegacyDocumentImportError(
      'invalid_schema',
      `${role} schema is not a safe SQL identifier`
    );
  }
  return `"${value}"`;
}

function validateOptions(options: LegacyDocumentImportOptions): void {
  schemaIdent(options.sourceSchema, 'source');
  schemaIdent(options.targetSchema, 'target');
  if (options.sourceSchema === options.targetSchema || options.targetSchema === 'public') {
    throw new LegacyDocumentImportError(
      'invalid_schema',
      'source and target must be distinct; target cannot be public'
    );
  }
  if (options.mode === 'apply' && !/^[a-f0-9]{64}$/.test(options.planDigest ?? '')) {
    throw new LegacyDocumentImportError(
      'plan_digest_required',
      'apply requires a reviewed dry-run plan digest'
    );
  }
  if (options.mode !== 'apply' && options.planDigest !== undefined) {
    throw new LegacyDocumentImportError('invalid_cli', '计划摘要仅对 apply 有效');
  }
}

function emptyCounts(): Counts {
  return { document_revisions: 0, document_proposals: 0, document_receipts: 0 };
}

function keyColumn(table: TableName): string {
  if (table === 'document_revisions') return 'version';
  if (table === 'document_proposals') return 'proposal_id';
  return 'request_key';
}

function mapped(table: TableName, source: string, target: string): string {
  return `SELECT d.*, m.identity_user_id AS target_owner_user_id,
                 m.action AS migration_action, u.tenant_id AS target_tenant_id
            FROM ${source}."${table}" d
       LEFT JOIN ${target}."identity_migration_map" m ON m.legacy_user_id = d.owner_user_id
       LEFT JOIN ${target}."identity_users" u ON u.id = m.identity_user_id`;
}

function contentFields(table: TableName, alias: string): string {
  if (table === 'document_revisions') {
    return `${alias}.version, ${alias}.content_digest, encode(sha256(${alias}.content), 'hex')`;
  }
  if (table === 'document_proposals') {
    return `${alias}.proposal_id, ${alias}.base_version, ${alias}.proposal_digest,
      encode(sha256(${alias}.content), 'hex'), ${alias}.metadata, ${alias}.status`;
  }
  return `${alias}.request_key, ${alias}.request_digest, ${alias}.response`;
}

function differences(table: TableName): string {
  const created = 't.created_at IS DISTINCT FROM m.created_at';
  if (table === 'document_revisions') {
    return `${created} OR t.content IS DISTINCT FROM m.content
      OR t.content_digest IS DISTINCT FROM m.content_digest
      OR t.format IS DISTINCT FROM '' OR t.source_name IS DISTINCT FROM ''`;
  }
  if (table === 'document_proposals') {
    return `${created} OR t.base_version IS DISTINCT FROM m.base_version
      OR t.proposal_digest IS DISTINCT FROM m.proposal_digest
      OR t.content IS DISTINCT FROM m.content OR t.metadata IS DISTINCT FROM m.metadata
      OR t.status IS DISTINCT FROM m.status`;
  }
  return `${created} OR t.request_digest IS DISTINCT FROM m.request_digest
    OR t.response IS DISTINCT FROM m.response`;
}

interface CountRow extends QueryResultRow {
  count: string;
}

async function countUnsafeRows(
  client: PoolClient,
  table: TableName,
  source: string,
  target: string
): Promise<{ unmapped: number; collisions: number }> {
  const projection = mapped(table, source, target);
  const key = keyColumn(table);
  const result = await client.query<{ unmapped: string; collisions: string }>(
    `WITH mapped AS (${projection}),
      collision_keys AS (
        SELECT target_tenant_id, target_owner_user_id, document_id, ${key}
          FROM mapped WHERE target_tenant_id IS NOT NULL AND target_owner_user_id IS NOT NULL
          GROUP BY 1, 2, 3, 4 HAVING count(*) > 1
      )
      SELECT (SELECT count(*) FROM mapped WHERE target_tenant_id IS NULL
        OR target_owner_user_id IS NULL
        OR migration_action NOT IN ('migrated', 'skipped-duplicate'))::text AS unmapped,
        (SELECT count(*) FROM collision_keys)::text AS collisions`
  );
  const row = result.rows[0];
  return { unmapped: Number(row?.unmapped), collisions: Number(row?.collisions) };
}

async function sourceFingerprint(
  client: PoolClient,
  table: TableName,
  source: string,
  target: string,
  hash: ReturnType<typeof createHash>
): Promise<number> {
  const key = keyColumn(table);
  const result = await client.query<{ fingerprint: string }>(
    `WITH mapped AS (${mapped(table, source, target)})
      SELECT jsonb_build_array(m.tenant_id, m.owner_user_id, m.target_tenant_id,
        m.target_owner_user_id, m.migration_action, m.document_id,
        ${contentFields(table, 'm')},
        to_char(m.created_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"'))::text
        AS fingerprint
      FROM mapped m ORDER BY m.tenant_id, m.owner_user_id, m.document_id, m.${key}`
  );
  hash.update(`${table}\n`);
  for (const row of result.rows) {
    if (table === 'document_revisions') {
      const fields = JSON.parse(row.fingerprint) as unknown[];
      if (fields[7] !== fields[8]) {
        throw new LegacyDocumentImportError(
          'invalid_source_digest',
          'a historical document revision digest does not match its bytes'
        );
      }
    }
    hash.update(`${row.fingerprint}\n`);
  }
  return result.rowCount ?? 0;
}

async function overlap(
  client: PoolClient,
  table: TableName,
  source: string,
  target: string
): Promise<{ present: number; conflicts: number }> {
  const key = keyColumn(table);
  const result = await client.query<{ present: string; conflicts: string }>(
    `WITH mapped AS (${mapped(table, source, target)})
      SELECT count(t.${key})::text AS present,
        count(*) FILTER (WHERE t.${key} IS NOT NULL AND (${differences(table)}))::text AS conflicts
      FROM mapped m LEFT JOIN ${target}."${table}" t
        ON t.tenant_id = m.target_tenant_id
       AND t.owner_user_id = m.target_owner_user_id
       AND t.document_id = m.document_id AND t.${key} = m.${key}`
  );
  const row = result.rows[0];
  return { present: Number(row?.present), conflicts: Number(row?.conflicts) };
}

function copySql(table: TableName, source: string, target: string): string {
  const base = 'tenant_id, owner_user_id, document_id';
  const key = keyColumn(table);
  if (table === 'document_revisions') {
    return `WITH mapped AS (${mapped(table, source, target)})
      INSERT INTO ${target}."${table}"
        (${base}, version, content, content_digest, format, source_name, created_at)
      SELECT target_tenant_id, target_owner_user_id, document_id, version,
        content, content_digest, '', '', created_at FROM mapped WHERE true
      ON CONFLICT (${base}, ${key}) DO NOTHING`;
  }
  const fields =
    table === 'document_proposals'
      ? 'proposal_id, base_version, proposal_digest, content, metadata, status'
      : 'request_key, request_digest, response';
  return `WITH mapped AS (${mapped(table, source, target)})
    INSERT INTO ${target}."${table}" (${base}, ${fields}, created_at)
    SELECT target_tenant_id, target_owner_user_id, document_id, ${fields}, created_at FROM mapped WHERE true
    ON CONFLICT (${base}, ${key}) DO NOTHING`;
}

export async function importLegacyDocumentHistory(
  pool: Pool,
  options: LegacyDocumentImportOptions
): Promise<LegacyDocumentImportReport> {
  validateOptions(options);
  const source = schemaIdent(options.sourceSchema, 'source');
  const target = schemaIdent(options.targetSchema, 'target');
  const mode = options.mode ?? 'dry-run';
  const client = await pool.connect();
  try {
    await client.query(
      mode === 'apply'
        ? 'BEGIN ISOLATION LEVEL REPEATABLE READ'
        : 'BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY'
    );
    // The normal API pool has a 5-second statement limit; a 130 MB historical
    // snapshot needs a bounded, import-only allowance without changing API limits.
    await client.query("SET LOCAL statement_timeout = '120s'");
    await client.query("SET LOCAL lock_timeout = '10s'");
    if (mode === 'apply') {
      await client.query(
        `LOCK TABLE ${target}."identity_migration_map", ${target}."identity_users" IN SHARE MODE`
      );
      await client.query(
        `LOCK TABLE ${TABLES.map((table) => `${target}."${table}"`).join(', ')} IN SHARE ROW EXCLUSIVE MODE`
      );
    }
    const hash = createHash('sha256').update(
      `${VERSION}\n${options.sourceSchema}\n${options.targetSchema}\n`
    );
    const sourceCounts = emptyCounts();
    const alreadyPresent = emptyCounts();
    let duplicateOwnerRows = 0;
    for (const table of TABLES) {
      const unsafe = await countUnsafeRows(client, table, source, target);
      if (unsafe.unmapped > 0 || unsafe.collisions > 0) {
        throw new LegacyDocumentImportError(
          'unsafe_mapping',
          `${table}: ${unsafe.unmapped} unmapped rows and ${unsafe.collisions} projected-key collisions`
        );
      }
      sourceCounts[table] = await sourceFingerprint(client, table, source, target, hash);
      const existing = await overlap(client, table, source, target);
      if (existing.conflicts > 0) {
        throw new LegacyDocumentImportError(
          'target_conflict',
          `${table}: ${existing.conflicts} target rows differ from source`
        );
      }
      alreadyPresent[table] = existing.present;
      hash.update(`present:${table}:${existing.present}\n`);
    }
    const duplicateOwners = await client.query<CountRow>(
      `SELECT count(*)::text AS count FROM ${source}."document_revisions" d
        JOIN ${target}."identity_migration_map" m ON m.legacy_user_id = d.owner_user_id
       WHERE m.action = 'skipped-duplicate'`
    );
    duplicateOwnerRows = Number(duplicateOwners.rows[0]?.count);
    const planDigest = hash.digest('hex');
    if (mode === 'apply' && planDigest !== options.planDigest) {
      throw new LegacyDocumentImportError(
        'plan_changed',
        'source, identity mapping, or target overlap changed since dry-run'
      );
    }
    const written = emptyCounts();
    const verified = emptyCounts();
    if (mode === 'apply') {
      for (const table of TABLES) {
        const result = await client.query(copySql(table, source, target));
        written[table] = result.rowCount ?? 0;
      }
      for (const table of TABLES) {
        const result = await overlap(client, table, source, target);
        if (result.conflicts > 0 || result.present !== sourceCounts[table]) {
          throw new LegacyDocumentImportError(
            'reconcile_failed',
            `${table}: target verification failed`
          );
        }
        verified[table] = result.present;
      }
    }
    await client.query(mode === 'apply' ? 'COMMIT' : 'ROLLBACK');
    return {
      mode,
      sourceSchema: options.sourceSchema,
      targetSchema: options.targetSchema,
      planDigest,
      capturedAt: new Date().toISOString(),
      source: sourceCounts,
      alreadyPresent,
      written,
      verified,
      duplicateOwnerRows
    };
  } catch (error) {
    await client.query('ROLLBACK').catch(() => {});
    throw error;
  } finally {
    client.release();
  }
}
