import { createHash } from 'node:crypto';
import type { Pool, PoolClient, QueryResultRow } from 'pg';
import type { ObjectStore } from '@keeco/storage';
import { encodeTraceArchiveAsync } from './codec.js';
import { traceArchiveKey } from './keys.js';

/**
 * Legacy trace cold-archive: the old system's public.gateway_request_traces
 * (2139 live rows) never becomes hot in keeco — it is read ONCE, read-only,
 * and each row lands directly in object storage as a gzipped JSON envelope
 * carrying the FULL legacy row verbatim (payloads, spans, stage events,
 * llm_capture_*, route_decision — nothing dropped) plus a trace_archive_ledger
 * row so list/detail/statistics keep covering them across the tier boundary.
 *
 * The source table is never written to and never deleted from: the legacy
 * system may still serve it; keeco only adds a verified cold copy. Plan
 * binding mirrors packages/usage/src/legacy-import.ts: the source is
 * snapshotted in one REPEATABLE READ READ ONLY transaction, every dry-run
 * prints a digest of that snapshot, and apply refuses a drifted source
 * instead of writing mixed-vintage archives. Re-runs converge via
 * ON CONFLICT (tenant_id, request_id) DO NOTHING.
 */

export class LegacyTraceArchiveError extends Error {
  constructor(
    readonly code: string,
    message: string
  ) {
    super(message);
    this.name = 'LegacyTraceArchiveError';
  }
}

export interface LegacyTraceArchiveOptions {
  /** Schema owning the legacy gateway_request_traces table (read-only). */
  readonly sourceSchema: string;
  /** Tenant stamped on ledger rows (keeco runtime tenant). */
  readonly tenantId: string;
  readonly mode?: 'dry-run' | 'apply';
  readonly planDigest?: string;
}

export interface LegacyTraceArchiveReport {
  readonly mode: 'dry-run' | 'apply';
  readonly sourceSchema: string;
  readonly tenantId: string;
  readonly planDigest: string;
  readonly snapshot: {
    readonly count: number;
    readonly tokenSum: string;
    readonly costSum: string;
    readonly maxCreatedAt: string | null;
    readonly capturedAt: string;
  };
  readonly counts: {
    readonly scanned: number;
    readonly archivable: number;
    readonly uploaded: number;
    readonly ledgerRows: number;
    readonly skippedUnmapped: number;
    readonly conflicts: number;
  };
  readonly bytes: number;
  readonly tokenSums: { readonly source: string; readonly ledger: string };
  readonly reconciled: boolean;
  readonly skippedSample: readonly { readonly requestId: string; readonly reason: string }[];
}

interface LegacyTraceRow extends QueryResultRow {
  request_id: string;
  tenant_id: string;
  user_id: string;
  model_catalog_id: string | null;
  status: string;
  prompt_tokens: number;
  completion_tokens: number;
  total_tokens: number;
  cost_cents: number;
  cost_currency: string;
  latency_ms: number;
  created_at: Date;
}

interface SnapshotSummary {
  readonly count: number;
  readonly tokenSum: string;
  readonly costSum: string;
  readonly maxCreatedAt: string | null;
}

function quoteIdent(name: string): string {
  if (!/^[a-z_][a-z0-9_]{0,62}$/.test(name)) throw new Error(`Invalid identifier: ${name}`);
  return `"${name}"`;
}

function digestOf(summary: SnapshotSummary): string {
  const canonical = JSON.stringify({
    count: summary.count,
    tokenSum: summary.tokenSum,
    costSum: summary.costSum,
    maxCreatedAt: summary.maxCreatedAt
  });
  return createHash('sha256').update(canonical).digest('hex');
}

function sumTokens(rows: readonly Pick<LegacyTraceRow, 'total_tokens'>[]): string {
  return rows.reduce((sum, row) => sum + BigInt(row.total_tokens), 0n).toString();
}

async function captureSnapshot(
  client: PoolClient,
  sourceSchema: string
): Promise<{ summary: SnapshotSummary; rows: Record<string, unknown>[] }> {
  const source = quoteIdent(sourceSchema);
  await client.query('BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY');
  // Bulk snapshot over VPN can exceed the pool's 5s default; this
  // transaction-local raise covers the two scans below only.
  await client.query('SET LOCAL statement_timeout = 300000');
  try {
    const aggregate = await client.query<{
      count: string;
      token_sum: string | null;
      cost_sum: string | null;
      max_created: Date | null;
    }>(
      `SELECT count(*) AS count,
              sum(total_tokens)::text AS token_sum,
              sum(cost_cents)::text AS cost_sum,
              max(created_at) AS max_created
         FROM ${source}.gateway_request_traces`
    );
    const rows = (
      await client.query<Record<string, unknown>>(
        `SELECT * FROM ${source}.gateway_request_traces ORDER BY created_at, request_id`
      )
    ).rows;
    await client.query('COMMIT');
    const head = aggregate.rows[0]!;
    return {
      summary: {
        count: Number(head.count),
        tokenSum: head.token_sum ?? '0',
        costSum: head.cost_sum ?? '0',
        maxCreatedAt: head.max_created ? head.max_created.toISOString() : null
      },
      rows
    };
  } catch (error) {
    await client.query('ROLLBACK').catch(() => {});
    throw error;
  }
}

export async function archiveLegacyTraces(
  pool: Pool,
  store: ObjectStore,
  options: LegacyTraceArchiveOptions
): Promise<LegacyTraceArchiveReport> {
  const mode = options.mode ?? 'dry-run';
  const sourceSchema = quoteIdent(options.sourceSchema).slice(1, -1);
  if (!options.tenantId) {
    throw new LegacyTraceArchiveError('invalid_options', 'tenantId is required');
  }

  const capture = await pool.connect();
  let snapshot: Awaited<ReturnType<typeof captureSnapshot>>;
  try {
    snapshot = await captureSnapshot(capture, sourceSchema);
  } finally {
    capture.release();
  }
  const planDigest = digestOf(snapshot.summary);

  if (mode === 'apply') {
    if (!options.planDigest) {
      throw new LegacyTraceArchiveError(
        'plan_digest_required',
        'apply requires the planDigest printed by the dry-run'
      );
    }
    if (options.planDigest !== planDigest) {
      throw new LegacyTraceArchiveError(
        'source_drift',
        `source drifted since the dry-run: expected ${options.planDigest}, recomputed ${planDigest}`
      );
    }
  }

  // identity_migration_map lives in the keeco schema (pool search_path).
  const [userMap, identityUsers] = await Promise.all([
    pool.query<{ legacy_user_id: string; identity_user_id: string }>(
      `SELECT legacy_user_id, identity_user_id
         FROM identity_migration_map
        WHERE identity_user_id IS NOT NULL`
    ),
    pool.query<{ id: string; display_name: string | null }>(
      'SELECT id, display_name FROM identity_users'
    )
  ]);
  const identityByLegacy = new Map(userMap.rows.map((r) => [r.legacy_user_id, r.identity_user_id]));
  const displayNameById = new Map(identityUsers.rows.map((r) => [r.id, r.display_name]));

  const alreadyArchived = new Set(
    (
      await pool.query<{ request_id: string }>(
        'SELECT request_id FROM trace_archive_ledger WHERE tenant_id = $1 AND source = $2',
        [options.tenantId, 'legacy']
      )
    ).rows.map((r) => r.request_id)
  );

  const skipped: { requestId: string; reason: string }[] = [];
  const archivable: Record<string, unknown>[] = [];
  for (const row of snapshot.rows) {
    const identityUserId = identityByLegacy.get(row['user_id'] as string);
    if (!identityUserId) {
      skipped.push({
        requestId: String(row['request_id']),
        reason: `no identity mapping for legacy user ${String(row['user_id'])}`
      });
      continue;
    }
    archivable.push(row);
  }
  const fresh = archivable.filter((row) => !alreadyArchived.has(row['request_id'] as string));
  const tokenSumsSource = sumTokens(snapshot.rows as LegacyTraceRow[]);

  const reportBase = {
    mode,
    sourceSchema,
    tenantId: options.tenantId,
    planDigest,
    snapshot: {
      count: snapshot.summary.count,
      tokenSum: snapshot.summary.tokenSum,
      costSum: snapshot.summary.costSum,
      maxCreatedAt: snapshot.summary.maxCreatedAt,
      capturedAt: new Date().toISOString()
    },
    bytes: 0,
    tokenSums: { source: tokenSumsSource, ledger: '0' },
    reconciled: mode === 'dry-run',
    skippedSample: skipped.slice(0, 5)
  };

  if (mode === 'dry-run') {
    return {
      ...reportBase,
      counts: {
        scanned: snapshot.rows.length,
        archivable: archivable.length,
        uploaded: 0,
        ledgerRows: 0,
        skippedUnmapped: skipped.length,
        conflicts: archivable.length - fresh.length
      }
    };
  }

  // Upload before the ledger transaction. Include the envelope digest so a
  // competing upload cannot overwrite the bytes a committed ledger row references.
  const encoded: {
    row: LegacyTraceRow;
    identityUserId: string;
    key: string;
    sha256: string;
    bytes: number;
  }[] = [];
  for (const raw of fresh) {
    const row = raw as unknown as LegacyTraceRow;
    const identityUserId = identityByLegacy.get(row.user_id)!;
    const archive = await encodeTraceArchiveAsync(raw, new Date());
    const key = `${traceArchiveKey(row.tenant_id, row.created_at, row.request_id)}.${archive.sha256}`;
    await store.put(key, archive.body);
    encoded.push({ row, identityUserId, key, sha256: archive.sha256, bytes: archive.bytes });
  }

  const client = await pool.connect();
  let ledgerRows = 0;
  try {
    await client.query('BEGIN');
    for (const { row, identityUserId, key, sha256, bytes } of encoded) {
      const result = await client.query(
        `INSERT INTO trace_archive_ledger (
           tenant_id, request_id, archive_key, sha256, bytes, source, user_id,
           user_display_name, model_catalog_id, status, prompt_tokens,
           completion_tokens, total_tokens, cost_cents, cost_currency,
           latency_ms, created_at
         ) VALUES ($1,$2,$3,$4,$5,'legacy',$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16)
         ON CONFLICT (tenant_id, request_id) DO NOTHING`,
        [
          options.tenantId,
          row.request_id,
          key,
          sha256,
          bytes,
          identityUserId,
          displayNameById.get(identityUserId) ?? null,
          row.model_catalog_id,
          row.status,
          row.prompt_tokens,
          row.completion_tokens,
          row.total_tokens,
          row.cost_cents,
          row.cost_currency,
          row.latency_ms,
          row.created_at
        ]
      );
      ledgerRows += result.rowCount ?? 0;
    }
    await client.query('COMMIT');
  } catch (error) {
    await client.query('ROLLBACK').catch(() => {});
    throw error;
  } finally {
    client.release();
  }

  // Post-write verification: the ledger's token sum over archived request ids
  // must equal the source's token sum over the same rows. No smoke data.
  const archivedIds = encoded.map((e) => e.row.request_id);
  const ledgerSum = await pool.query<{ token_sum: string | null }>(
    `SELECT sum(total_tokens)::text AS token_sum
       FROM trace_archive_ledger
      WHERE tenant_id = $1 AND request_id = ANY($2)`,
    [options.tenantId, archivedIds]
  );
  const expectedSum = sumTokens(encoded.map((e) => e.row));
  const tokenSumLedger = ledgerSum.rows[0]?.token_sum ?? '0';

  return {
    ...reportBase,
    bytes: encoded.reduce((sum, e) => sum + e.bytes, 0),
    tokenSums: { source: expectedSum, ledger: tokenSumLedger },
    reconciled: tokenSumLedger === expectedSum,
    counts: {
      scanned: snapshot.rows.length,
      archivable: archivable.length,
      uploaded: encoded.length,
      ledgerRows,
      skippedUnmapped: skipped.length,
      conflicts: archivable.length - fresh.length
    }
  };
}

export const LEGACY_TRACE_ARCHIVE_USAGE = `Usage:
  node scripts/archive-legacy-traces.mjs --config <yaml> --source <schema>
  node scripts/archive-legacy-traces.mjs --config <yaml> --source <schema> --apply --plan-digest <hex>

Default is dry-run (zero writes: no objects, no ledger rows). --config and
--source are required. Configuration is YAML only; environment variables are
ignored. The legacy table is read-only for this tool: rows are copied to
object storage and recorded in trace_archive_ledger, never modified or
deleted. Apply binds to a previously reviewed plan digest.`;

export interface LegacyTraceArchiveCliArgs {
  readonly config: string;
  readonly source: string;
  readonly tenant?: string;
  readonly apply: boolean;
  readonly planDigest?: string;
}

function flagValue(argv: string[], name: string): string | undefined {
  const index = argv.indexOf(name);
  if (index < 0) return undefined;
  const value = argv[index + 1];
  if (value === undefined || value.startsWith('--')) {
    throw new LegacyTraceArchiveError('invalid_cli', `${name} requires a value`);
  }
  return value;
}

export function parseLegacyArchiveCliArgs(argv: string[]): LegacyTraceArchiveCliArgs {
  if (argv.includes('--help') || argv.includes('-h')) {
    throw new LegacyTraceArchiveError('usage', LEGACY_TRACE_ARCHIVE_USAGE);
  }
  const config = flagValue(argv, '--config');
  const source = flagValue(argv, '--source');
  if (!config || !source) {
    throw new LegacyTraceArchiveError('invalid_cli', LEGACY_TRACE_ARCHIVE_USAGE);
  }
  const tenant = flagValue(argv, '--tenant');
  const apply = argv.includes('--apply');
  const planDigest = flagValue(argv, '--plan-digest');
  if (apply && !planDigest) {
    throw new LegacyTraceArchiveError(
      'plan_digest_required',
      'apply requires --plan-digest from a reviewed dry-run'
    );
  }
  if (!apply && planDigest) {
    throw new LegacyTraceArchiveError(
      'invalid_cli',
      '--plan-digest is only valid together with --apply'
    );
  }
  return {
    config,
    source,
    ...(tenant ? { tenant } : {}),
    apply,
    ...(planDigest ? { planDigest } : {})
  };
}
