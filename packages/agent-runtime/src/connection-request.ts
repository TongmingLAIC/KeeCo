import {
  connectionRequirementSchema,
  connectionInteractionResponseSchema as responseSchema,
  type ConnectionInteractionResponse,
  type ConnectionRequirement,
  type NativeToolPreparationReference
} from '@keeco/contracts';
import { isBindingIntact, executionValueDigest } from './execution/binding.js';
import { runDeadlineAt, type RunRecord } from './domain/state.js';
import { connectionInstallation } from './run-connection-binding.js';
import {
  requireDefaultAgentRuntimeDeepEqual,
  requireDefaultAgentRuntimeHash
} from './platform-facilities.js';

export interface RecordConnectionRequestInput {
  readonly reference: NativeToolPreparationReference;
  readonly capabilityId: string;
  readonly argumentsDigest: string;
  readonly schemaDigest: string;
  readonly sideEffect: 'none' | 'idempotent' | 'external-unknown';
  /** From the trusted connection preparation port, never from model arguments. */
  readonly requirement: ConnectionRequirement;
  readonly expiresAt: string;
}
export interface ConnectionRequestDetails {
  readonly firstReference: NativeToolPreparationReference;
  readonly capabilityId: string;
  readonly argumentsDigest: string;
  readonly schemaDigest: string;
  readonly sideEffect: RecordConnectionRequestInput['sideEffect'];
  readonly requirement: ConnectionRequirement;
  readonly owner: { kind: 'account' | 'local-owner'; id: string; tenantId: string; userId: string };
}

export class ConnectionRequestDismissed extends Error {
  constructor() {
    super('connection_request_dismissed');
  }
}

/** Dismissal follows the account and operation even when the model changes arguments or tool aliases. */
export function connectionRequestTarget(run: RunRecord, request: ConnectionRequestDetails) {
  const tool = run.binding?.tools.find((t) => t.capability === request.capabilityId);
  if (!tool?.connector) throw new Error('connection_tool_missing');
  const { providerId, operationId, candidates } = request.requirement;
  return executionValueDigest([
    run.id,
    request.owner,
    connectionInstallation(tool),
    providerId,
    operationId,
    candidates
      .map((c) => JSON.stringify([c.kind, c.connectionId, c.kind === 'remote' ? c.linkId : null]))
      .sort()
  ]);
}
/** Only the host may supply actor after authenticating it and checking Session access.
 * A response records a choice, not a resource authorization. Consumers must re-prepare
 * and authorize the selected connection before dispatch. Remote run choices remain closed. */
export interface RespondConnectionRequestInput {
  readonly account?: import('./run-connection-binding.js').RunConnectionAccount;
  readonly preparation: RecordConnectionRequestInput;
  readonly requestId: string;
  readonly expectedRevision: number;
  readonly actor: ConnectionRequestDetails['owner'];
  readonly response: ConnectionRequestResponse;
}
export type ConnectionRequestResponse = ConnectionInteractionResponse;
export function admitConnectionResponse(
  input: RespondConnectionRequestInput,
  details: ConnectionRequestDetails
): ConnectionRequestResponse | null {
  const parsed = responseSchema.safeParse(input.response);
  return parsed.success &&
    Number.isSafeInteger(input.expectedRevision) &&
    input.expectedRevision > 0 &&
    requireDefaultAgentRuntimeDeepEqual().deepStrictEqual(input.actor, details.owner)
    ? parsed.data
    : null;
}
export function connectionResponseStatements(
  input: RespondConnectionRequestInput,
  response: ConnectionRequestResponse,
  digest: string,
  sqlite: boolean
) {
  const params = [
    input.requestId,
    input.preparation.reference.runId,
    input.preparation.reference.callId,
    input.preparation.reference.bindingDigest,
    digest,
    input.expectedRevision,
    JSON.stringify(response),
    response.kind
  ];
  const p = (n: number) => (sqlite ? `?${n}` : `$${n}`);
  const clock = sqlite ? "strftime('%Y-%m-%dT%H:%M:%fZ','now')" : 'clock_timestamp()';
  const payload = `${p(7)}${sqlite ? '' : '::jsonb'}`;
  const identity = `id=${p(1)} AND run_id=${p(2)} AND call_id=${p(3)} AND binding_digest=${p(4)} AND request_digest=${p(5)}`;
  const live = sqlite ? "julianday(expires_at)>julianday('now')" : 'expires_at>clock_timestamp()';
  return [
    {
      sql: `UPDATE agent_run_connection_requests SET response=${payload},status=${p(8)},revision=revision+1,responded_at=${clock}
        WHERE ${identity} AND status='pending' AND revision=${p(6)} AND ${live}`,
      params
    },
    {
      sql: `SELECT * FROM agent_run_connection_requests WHERE ${identity} AND revision=${p(6)}+1
        AND response=${payload} AND status=${p(8)} AND ${live}`,
      params,
      expectRows: 1
    }
  ];
}
export interface RunConnectionRequestRecord extends ConnectionRequestDetails {
  readonly response: ConnectionRequestResponse | null;
  readonly id: string;
  readonly runId: string;
  readonly callId: string;
  readonly bindingDigest: string;
  readonly requestDigest: string;
  readonly status: 'pending' | 'selected' | 'dismissed' | 'expired' | 'cancelled';
  readonly revision: number;
  readonly createdAt: string;
  readonly expiresAt: string;
}
export interface ConnectionPreparationRow {
  preparation_now: string | Date;
}

/** Preparation is distinct from admitted execution: no correlation may exist. */
export function nativeToolPreparationQuery(ref: NativeToolPreparationReference, sqlite: boolean) {
  const p = (n: number) => (sqlite ? '?' : `$${n}`);
  const clock = sqlite ? "strftime('%Y-%m-%dT%H:%M:%fZ','now')" : 'clock_timestamp()';
  return {
    sql: `SELECT r.*,${clock} AS preparation_now FROM agent_runs r
      JOIN agent_session_mappings m ON m.run_id=r.id AND m.tenant_id=r.tenant_id
      WHERE r.id=${p(1)} AND m.runtime_session_id=${p(2)} AND m.writer_fence=${p(3)}
      AND NOT EXISTS (SELECT 1 FROM agent_call_correlations c WHERE c.run_id=r.id AND c.call_id=${p(4)})
      AND r.lease_generation=${p(5)} AND ${sqlite ? "json_extract(r.binding,'$.closureDigest')" : "r.binding->>'closureDigest'"}=${p(6)}
      AND r.status='running' AND r.execution_kind='harness'
      AND ${sqlite ? "json_extract(r.barrier,'$.active')=0 AND r.execution_scope IS NULL" : "r.barrier->>'active'='false' AND keeco_owns_execution(r.execution_scope)"}
      AND m.released_at IS NULL AND ${sqlite ? "julianday(m.lease_expires_at)>julianday('now')" : 'm.lease_expires_at>clock_timestamp()'}`,
    params: [
      ref.runId,
      ref.runtimeSessionId,
      ref.writerFence,
      ref.callId,
      ref.generation,
      ref.bindingDigest
    ]
  };
}

export function admitConnectionRequest(
  input: RecordConnectionRequestInput,
  run: RunRecord,
  row: ConnectionPreparationRow
): {
  details: ConnectionRequestDetails;
  requestDigest: string;
  expiresAt: string;
  runDeadline: string;
} | null {
  const now = new Date(row.preparation_now).getTime();
  const parsed = connectionRequirementSchema.safeParse(input.requirement);
  const principal = run.binding?.principal;
  const tool = run.binding?.tools.find((entry) => entry.capability === input.capabilityId);
  const requested = Date.parse(input.expiresAt);
  const deadline = runDeadlineAt(run) ?? 253402300799000;
  if (
    input.reference.kind !== 'native-tool-preparation' ||
    !parsed.success ||
    !run.binding ||
    !isBindingIntact(run.binding) ||
    !principal ||
    principal.subject.kind !== 'user' ||
    !requireDefaultAgentRuntimeDeepEqual().deepStrictEqual(principal, run.input.principal) ||
    principal.tenantId !== run.tenantId ||
    principal.workspaceId !== run.workspaceId ||
    !Number.isFinite(now) ||
    !Number.isFinite(requested) ||
    !(Math.min(requested, deadline) > now) ||
    !/^sha256:[a-f0-9]{64}$/.test(input.argumentsDigest) ||
    !/^sha256:[a-f0-9]{64}$/.test(input.schemaDigest) ||
    !['none', 'idempotent', 'external-unknown'].includes(input.sideEffect) ||
    !tool?.connector ||
    tool.connector.connectionId !== null ||
    tool.connector.connectorId !== parsed.data.connectorId ||
    tool.capabilityVersion !== parsed.data.operationVersion ||
    tool.capability !== `connector.${parsed.data.connectorId}.${parsed.data.operationId}` ||
    !tool.operations.includes(parsed.data.operationId) ||
    !tool.connector.grantedOperations.includes(parsed.data.operationId)
  )
    return null;
  const account = principal.accountAuthentication;
  const local = principal.localOwnerAuthentication;
  if ((!account && !local) || (account && local)) return null;
  const owner: ConnectionRequestDetails['owner'] = {
    kind: local ? 'local-owner' : 'account',
    id: local?.ownerId ?? account!.accountId,
    tenantId: run.tenantId,
    userId: principal.subject.id
  };
  const requirement = {
    ...parsed.data,
    requestedScopes: [...new Set(parsed.data.requestedScopes)].sort()
  };
  const details: ConnectionRequestDetails = {
    firstReference: { ...input.reference },
    capabilityId: input.capabilityId,
    argumentsDigest: input.argumentsDigest,
    schemaDigest: input.schemaDigest,
    sideEffect: input.sideEffect,
    requirement,
    owner
  };
  // Reclaim advances generation and writer; it must not change the human choice.
  // Presentation/candidates may evolve, but the accepted operation/scopes cannot.
  const identity = [
    'connection-request/v1',
    run.id,
    input.reference.runtimeSessionId,
    input.reference.callId,
    run.binding.closureDigest,
    input.capabilityId,
    input.argumentsDigest,
    input.schemaDigest,
    input.sideEffect,
    owner,
    requirement.providerId,
    requirement.connectorId,
    requirement.operationId,
    requirement.operationVersion,
    requirement.requestedScopes
  ];
  return {
    details,
    requestDigest: `sha256:${requireDefaultAgentRuntimeHash().sha256Hex(JSON.stringify(identity))}`,
    expiresAt: new Date(Math.min(requested, deadline)).toISOString(),
    runDeadline: new Date(deadline).toISOString()
  };
}

export function toConnectionRequest(row: Record<string, unknown>): RunConnectionRequestRecord {
  const details = (
    typeof row['details'] === 'string' ? JSON.parse(row['details']) : row['details']
  ) as ConnectionRequestDetails;
  const response =
    typeof row['response'] === 'string' ? JSON.parse(row['response']) : row['response'];
  return {
    ...details,
    response: (response ?? null) as ConnectionRequestResponse | null,
    id: String(row['id']),
    runId: String(row['run_id']),
    callId: String(row['call_id']),
    bindingDigest: String(row['binding_digest']),
    requestDigest: String(row['request_digest']),
    status: row['status'] as RunConnectionRequestRecord['status'],
    revision: Number(row['revision']),
    createdAt: new Date(row['created_at'] as string | Date).toISOString(),
    expiresAt: new Date(row['expires_at'] as string | Date).toISOString()
  };
}

export type PreparedConnectionRequestObservation =
  { kind: 'absent' } | { kind: 'request'; request: RunConnectionRequestRecord; expired: boolean };
export type NativeConnectionChoice =
  | { kind: 'absent' }
  | {
      kind: 'selected';
      selection: Extract<ConnectionRequestResponse, { kind: 'selected' }>['selection'];
      expiresAt: string;
    };
export interface ConnectionRequestRow {
  connection_request: Record<string, unknown> | string | null;
}
/** Read the request and execution authority in the same database snapshot. */
export function withConnectionRequestQuery(
  query: { sql: string; params: (string | number)[] },
  callId: string,
  sqlite: boolean
) {
  const fields = [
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
  ];
  const record = sqlite
    ? `CASE WHEN q.id IS NULL THEN NULL ELSE json_object(${fields.map((f) => `'${f}',q.${f}`).join(',')}) END`
    : 'row_to_json(q)';
  return {
    sql: query.sql
      .replace('SELECT r.*,', `SELECT r.*,${record} AS connection_request,`)
      .replace(
        'WHERE r.id=',
        `LEFT JOIN agent_run_connection_requests q ON q.run_id=r.id AND q.call_id=${sqlite ? '?' : '$4'} WHERE r.id=`
      ),
    params: sqlite ? [callId, ...query.params] : query.params
  };
}
function requestFromRow(row: ConnectionRequestRow): RunConnectionRequestRecord | null {
  const raw = row.connection_request;
  return raw === null ? null : toConnectionRequest(typeof raw === 'string' ? JSON.parse(raw) : raw);
}
export function preparedConnectionRequestSnapshot(
  ref: NativeToolPreparationReference,
  run: RunRecord,
  row: ConnectionRequestRow & ConnectionPreparationRow
): PreparedConnectionRequestObservation | null {
  const now = new Date(row.preparation_now).getTime();
  if (
    ref.kind !== 'native-tool-preparation' ||
    !run.binding ||
    !isBindingIntact(run.binding) ||
    !requireDefaultAgentRuntimeDeepEqual().deepStrictEqual(
      run.input.principal,
      run.binding.principal
    ) ||
    !Number.isFinite(now) ||
    !((runDeadlineAt(run) ?? Infinity) > now)
  )
    return null;
  const request = requestFromRow(row);
  if (!request) return { kind: 'absent' };
  if (
    request.bindingDigest !== ref.bindingDigest ||
    request.firstReference.runtimeSessionId !== ref.runtimeSessionId
  )
    return null;
  return { kind: 'request', request, expired: !(Date.parse(request.expiresAt) > now) };
}
export function nativeConnectionChoiceSnapshot(
  snapshot: import('./native-tool-dispatch.js').NativeToolDispatchSnapshot | null,
  run: RunRecord,
  row: ConnectionRequestRow & { native_now: string | Date }
): NativeConnectionChoice | null {
  if (!snapshot) return null;
  const request = requestFromRow(row);
  if (!request) return { kind: 'absent' };
  const response = responseSchema.safeParse(request.response);
  if (
    request.status !== 'selected' ||
    !response.success ||
    response.data.kind !== 'selected' ||
    request.capabilityId !== snapshot.capabilityId ||
    request.schemaDigest !== snapshot.schemaDigest ||
    request.sideEffect !== snapshot.sideEffect ||
    request.argumentsDigest !== executionValueDigest(snapshot.arguments)
  )
    return null;
  const ref = snapshot.reference;
  const admitted = admitConnectionRequest(
    {
      reference: {
        kind: 'native-tool-preparation',
        runId: ref.runId,
        runtimeSessionId: ref.runtimeSessionId,
        writerFence: ref.writerFence,
        callId: ref.callId,
        generation: ref.generation,
        bindingDigest: ref.bindingDigest
      },
      capabilityId: request.capabilityId,
      argumentsDigest: request.argumentsDigest,
      schemaDigest: request.schemaDigest,
      sideEffect: request.sideEffect,
      requirement: request.requirement,
      expiresAt: request.expiresAt
    },
    run,
    { preparation_now: row.native_now }
  );
  return admitted?.requestDigest === request.requestDigest
    ? { kind: 'selected', selection: response.data.selection, expiresAt: request.expiresAt }
    : null;
}

/** Compatibility for the external-application preparation owner. */
export const connectionPreparationQuery = nativeToolPreparationQuery;
