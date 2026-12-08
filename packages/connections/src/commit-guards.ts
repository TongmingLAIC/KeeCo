import {
  StorageEngineError,
  type EngineValue,
  type StorageTransaction
} from '@keeco/storage/driver';
import type { AuthMethodControlSnapshot } from './auth-commit.js';

type Row = Record<string, EngineValue>;

/** Thrown inside a commit; the store reports it as `connection_core_conflict`. */
export class CommitRefused extends Error {}

/** The single row a guarded statement must touch; anything else refuses the commit. */
export async function exactlyOne(
  tx: StorageTransaction,
  sql: string,
  params: readonly EngineValue[]
): Promise<Row> {
  const { rows } = await tx.query(sql, params);
  if (rows.length !== 1) throw new CommitRefused();
  return rows[0]!;
}

/**
 * The single row this commit depends on and does not write: nobody changes or
 * deletes it until the transaction ends. `sql` is a plain SELECT of that row.
 */
export async function held(
  tx: StorageTransaction,
  sql: string,
  params: readonly EngineValue[]
): Promise<void> {
  try {
    await tx.guard([{ sql, params: [...params], expectRows: 1 }]);
  } catch (error) {
    if (error instanceof StorageEngineError && error.code === 'engine_expectation_failed')
      throw new CommitRefused();
    throw error;
  }
}

export const liveNow = (): string => new Date().toISOString();

/**
 * The plugin control row stays enabled, idle and at this revision until the
 * transaction ends: disabling it waits, and then sees what this transaction
 * committed.
 */
export async function holdMethodControl(
  tx: StorageTransaction,
  control: AuthMethodControlSnapshot
): Promise<void> {
  await held(
    tx,
    `SELECT scope_key FROM runtime_plugin_controls
      WHERE scope_key=? AND plugin_key=? AND revision=? AND enabled=1 AND phase='idle'`,
    [control.scopeKey, control.key, control.revision]
  );
}

function parsed(value: EngineValue | undefined): unknown {
  if (typeof value !== 'string') return value;
  try {
    return JSON.parse(value);
  } catch {
    throw new CommitRefused();
  }
}

/** An attempt sealed to a method control commits only under exactly that control. */
export function requireAttemptControl(
  stored: EngineValue | undefined,
  control: AuthMethodControlSnapshot | null | undefined
): void {
  const sealed = parsed(stored);
  if (sealed === null || sealed === undefined) return;
  const record = sealed as Partial<Record<keyof AuthMethodControlSnapshot, unknown>>;
  if (
    !control ||
    typeof sealed !== 'object' ||
    record.scopeKey !== control.scopeKey ||
    record.key !== control.key ||
    typeof record.revision !== 'number' ||
    record.revision !== control.revision
  )
    throw new CommitRefused();
}

/** An attempt opened against a connection commits only onto the state it saw. */
export function requireAttemptSnapshot(
  stored: EngineValue | undefined,
  expected: { readonly revision: number; readonly status: string } | null
): void {
  const snapshot = parsed(stored) as { revision?: unknown; status?: unknown } | null | undefined;
  if (
    !expected ||
    !snapshot ||
    typeof snapshot !== 'object' ||
    typeof snapshot.revision !== 'number' ||
    snapshot.revision !== expected.revision ||
    snapshot.status !== expected.status
  )
    throw new CommitRefused();
}

const LEASE = `((lease_owner IS NULL AND CAST(? AS TEXT) IS NULL) OR (lease_owner=? AND lease_until>?))`;

/** The attempt's lease predicate and its parameters, at the app clock `now`. */
export function attemptLease(
  leaseOwner: string | null,
  now: string
): { sql: string; params: EngineValue[] } {
  return {
    sql: `(expires_at IS NULL OR expires_at>?) AND ${LEASE}`,
    params: [now, leaseOwner, leaseOwner, now]
  };
}

/** Upserts a prepared sealed record at `now`. */
export async function publishCredential(
  tx: StorageTransaction,
  record: { tenantId: string; scope: string; id: string; sealedPayload: string },
  now: string
): Promise<void> {
  await exactlyOne(
    tx,
    `INSERT INTO credential_records (tenant_id,scope,record_id,sealed_payload,created_at,updated_at)
     VALUES (?,?,?,?,?,?) ON CONFLICT (tenant_id,scope,record_id)
     DO UPDATE SET sealed_payload=excluded.sealed_payload, updated_at=excluded.updated_at
     RETURNING record_id`,
    [record.tenantId, record.scope, record.id, record.sealedPayload, now, now]
  );
}
