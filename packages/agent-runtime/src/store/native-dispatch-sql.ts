import { ownsExecution, type EngineValue, type StorageEngine } from '@keeco/storage/driver';
import type { NativeToolDispatchReference, NativeToolPreparationReference } from '@keeco/contracts';

type Query = { sql: string; params: EngineValue[] };

const REQUEST_COLUMNS = [
  'id',
  'run_id',
  'call_id',
  'binding_digest',
  'request_digest',
  'details',
  'status',
  'revision',
  'response',
  'created_at',
  'expires_at'
] as const;

/** The live, owned harness Run under the writer fence of one runtime session. */
function liveNativeRun(
  engine: Pick<StorageEngine, 'executionScope'>,
  generation: number,
  bindingDigest: string,
  now: string
): Query {
  const owned = ownsExecution(engine, 'r.execution_scope');
  return {
    sql: `r.lease_generation = ? AND r.closure_digest = ?
      AND r.status = 'running' AND r.execution_kind = 'harness' AND r.barrier_active = false
      AND ${owned.sql} AND m.released_at IS NULL AND m.lease_expires_at > ?`,
    params: [generation, bindingDigest, ...owned.params, now]
  };
}

function withRequest(select: string, from: string, callId: string | null): Query {
  return callId === null
    ? { sql: `${select} FROM ${from}`, params: [] }
    : {
        sql: `${select}, ${REQUEST_COLUMNS.map((column) => `q.${column} AS request_${column}`).join(', ')}
          FROM ${from} LEFT JOIN agent_run_connection_requests q ON q.run_id = r.id AND q.call_id = ?`,
        params: [callId]
      };
}

/**
 * The native call in flight under the original claim-time writer fence,
 * never a newly read holder. With `requestCallId`, the connection request of
 * that call is read in the same snapshot.
 */
export function nativeDispatchQuery(
  engine: Pick<StorageEngine, 'executionScope'>,
  reference: NativeToolDispatchReference,
  now: string,
  requestCallId: string | null = null
): Query {
  const head = withRequest(
    'SELECT r.*, c.intent AS native_intent, m.lease_expires_at AS native_lease_expires_at',
    `agent_runs r JOIN agent_session_mappings m ON m.run_id = r.id AND m.tenant_id = r.tenant_id
      JOIN agent_call_correlations c ON c.run_id = r.id AND c.writer_fence = m.writer_fence`,
    requestCallId
  );
  const live = liveNativeRun(engine, reference.generation, reference.bindingDigest, now);
  return {
    sql: `${head.sql}
      WHERE r.id = ? AND m.runtime_session_id = ? AND m.writer_fence = ?
        AND c.call_id = ? AND c.attempt_id = ? AND ${live.sql}
        AND c.kind = 'tool' AND c.dispatch_state = 'in-flight'
        AND c.receipt_recorded_at IS NULL AND c.receipt IS NULL`,
    params: [
      ...head.params,
      reference.runId,
      reference.runtimeSessionId,
      reference.writerFence,
      reference.callId,
      reference.attemptId,
      ...live.params
    ]
  };
}

/** Preparation is distinct from admitted execution: no correlation may exist. */
export function nativePreparationQuery(
  engine: Pick<StorageEngine, 'executionScope'>,
  reference: NativeToolPreparationReference,
  now: string,
  requestCallId: string | null = null
): Query {
  const head = withRequest(
    'SELECT r.*',
    'agent_runs r JOIN agent_session_mappings m ON m.run_id = r.id AND m.tenant_id = r.tenant_id',
    requestCallId
  );
  const live = liveNativeRun(engine, reference.generation, reference.bindingDigest, now);
  return {
    sql: `${head.sql}
      WHERE r.id = ? AND m.runtime_session_id = ? AND m.writer_fence = ?
        AND NOT EXISTS (SELECT 1 FROM agent_call_correlations c WHERE c.run_id = r.id AND c.call_id = ?)
        AND ${live.sql}`,
    params: [
      ...head.params,
      reference.runId,
      reference.runtimeSessionId,
      reference.writerFence,
      reference.callId,
      ...live.params
    ]
  };
}

/** The connection request row a request-joined query read, or null when there is none. */
export function joinedRequest(
  row: Record<string, EngineValue>
): Record<string, EngineValue> | null {
  return row['request_id'] == null
    ? null
    : Object.fromEntries(REQUEST_COLUMNS.map((column) => [column, row[`request_${column}`]!]));
}

/** The legacy attempt still current: running Run, dispatched call, unexpired lease and deadline. */
export function legacyDispatchQuery(
  input: {
    runId: string;
    callId: string;
    attemptId: string;
    generation: number;
    bindingDigest: string;
  },
  now: string
): Query {
  return {
    sql: `SELECT 1 AS current FROM agent_runs r JOIN agent_calls c ON c.run_id = r.id
      JOIN agent_attempts a ON a.run_id = r.id AND a.call_id = c.id
      WHERE r.id = ? AND c.id = ? AND a.id = ? AND r.status = 'running'
        AND r.lease_generation = ? AND c.generation = r.lease_generation AND a.generation = r.lease_generation
        AND r.barrier_active = false AND r.closure_digest = ?
        AND c.status = 'dispatched' AND a.status = 'in-flight'
        AND a.lease_expires_at > ? AND (c.deadline_at IS NULL OR c.deadline_at > ?)`,
    params: [
      input.runId,
      input.callId,
      input.attemptId,
      input.generation,
      input.bindingDigest,
      now,
      now
    ]
  };
}
