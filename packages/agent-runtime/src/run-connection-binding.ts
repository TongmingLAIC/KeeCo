import {
  pluginPermissionConnectorId,
  type NativeToolDispatchReference,
  type ResolveResultView
} from '@keeco/contracts';
import {
  nativeToolDispatchQuery,
  type NativeToolDispatchSnapshot
} from './native-tool-dispatch.js';
import { executionValueDigest, isBindingIntact, type BoundTool } from './execution/binding.js';
import type { PriorOperationState } from './execution/target.js';
import {
  runDeadlineAt,
  type RunRecord,
  type CallRecord,
  type AttemptRecord
} from './domain/state.js';

/** A resource reference in the existing Run ledger, never a permission or credential. */
export type RunConnectionSelection = Exclude<ResolveResultView, { kind: 'required' }>;
export interface RunConnectionScope {
  readonly providerId: string;
  readonly connectorIds: readonly string[];
  readonly installationId?: string;
}
export interface RunConnectionAccount {
  readonly scope: RunConnectionScope;
  readonly subject: string;
}
export interface RunConnectionPin {
  readonly selection: RunConnectionSelection;
  readonly subject?: string;
}

export function connectionInstallation(tool: BoundTool) {
  return [
    tool.plugin?.installationId ?? null,
    tool.connector?.storeBinding?.installationId ?? null,
    tool.sessionPlugin && 'installationId' in tool.sessionPlugin
      ? tool.sessionPlugin.installationId
      : null
  ];
}

/** Derive the owner and installation only from the accepted Run, never from a choice supplied by the UI. */
export function connectionPinScope(run: RunRecord, connectorId: string, scope: RunConnectionScope) {
  const binding = run.binding;
  const principal = binding?.principal;
  const account = principal?.accountAuthentication?.accountId;
  const local = principal?.localOwnerAuthentication?.ownerId;
  const tool = binding?.tools.find((t) =>
    scope.installationId
      ? t.plugin?.installationId === scope.installationId &&
        t.capability === 'plugin.native-' + scope.installationId
      : t.connector?.connectorId === connectorId
  );
  if (
    !binding ||
    !isBindingIntact(binding) ||
    !principal ||
    !tool ||
    principal.subject.kind !== 'user' ||
    !!account === !!local ||
    principal.tenantId !== run.tenantId ||
    principal.workspaceId !== run.workspaceId ||
    executionValueDigest(principal) !== executionValueDigest(run.input.principal) ||
    !scope.providerId ||
    !scope.connectorIds.includes(connectorId)
  )
    throw new Error('connection_scope_invalid');
  const session = run.sessionId;
  if (session && session !== run.input.sessionContext?.sessionId)
    throw new Error('connection_session_mismatch');
  const installed = connectionInstallation(tool);
  const key = executionValueDigest([
    run.tenantId,
    run.workspaceId,
    account ? ['account', account] : ['local-owner', local],
    session ? ['session', session] : ['run', run.id],
    scope.providerId,
    installed
  ]);
  const ids = new Set(scope.connectorIds);
  const aliases = new Set([connectorId]);
  let sealed: RunConnectionPin | null = null;
  if (!scope.installationId) {
    for (const candidate of binding.tools) {
      const connector = candidate.connector;
      if (
        !connector ||
        !ids.has(connector.connectorId) ||
        !connectionInstallation(candidate).every((id, index) => id === installed[index])
      )
        continue;
      aliases.add(connector.connectorId);
      // A legacy selection constrains sibling tools even before it has a ledger row.
      if (!connector.storeBinding && connector.connectionId)
        sealed = legacyConnectionPin(sealed, {
          kind: 'local',
          connectionId: connector.connectionId
        });
    }
  }
  return { key, aliases, sealed, bindingDigest: binding.closureDigest };
}

export function compatiblePin(
  pin: RunConnectionPin | null,
  selection: RunConnectionSelection,
  subject?: string
) {
  return (
    !pin ||
    (pin.selection.kind === selection.kind &&
      pin.selection.connectionId === selection.connectionId &&
      (pin.selection.kind !== 'remote' ||
        (selection.kind === 'remote' && selection.linkId === pin.selection.linkId)) &&
      (!pin.subject || !subject || pin.subject === subject))
  );
}

export function legacyConnectionPin(
  pin: RunConnectionPin | null,
  selection: RunConnectionSelection
) {
  if (!compatiblePin(pin, selection)) throw new Error('connection_pin_conflict');
  return pin ?? { selection };
}

export interface BindRunConnectionInput {
  account?: RunConnectionAccount;
  bundlePermission?: { operation: string; index: number; argumentsDigest: string };
  businessOperation?: import('@keeco/contracts').BusinessOperationDeclaration;
  native?: NativeToolDispatchReference;
  runId: string;
  callId: string;
  attemptId: string;
  generation: number;
  bindingDigest: string;
  connectorId: string;
  selection: RunConnectionSelection;
}
export class RunConnectionOperationConflict extends Error {
  constructor(readonly state: PriorOperationState) {
    super('run_connection_operation_' + state);
  }
}
function admitsPermission(input: BindRunConnectionInput, tool: BoundTool, call: CallRecord) {
  const proof = input.bundlePermission;
  const installation = tool.plugin;
  if (proof)
    return (
      installation &&
      input.selection.kind === 'local' &&
      input.account?.scope.installationId === installation.installationId &&
      tool.capability === 'plugin.native-' + installation.installationId &&
      tool.operations.includes(proof.operation) &&
      call.input.operation === proof.operation &&
      executionValueDigest(call.input.arguments) === proof.argumentsDigest &&
      Number.isSafeInteger(proof.index) &&
      proof.index >= 0 &&
      input.connectorId ===
        pluginPermissionConnectorId(
          installation.installationId,
          installation.packageDigest,
          proof.operation,
          proof.index
        )
    );
  const connector = tool.connector;
  return (
    !input.account?.scope.installationId &&
    connector?.connectorId === input.connectorId &&
    (connector.storeBinding
      ? input.selection.kind === 'local' && connector.connectionId === input.selection.connectionId
      : connector.connectionId === null) &&
    connector.grantedOperations.some(
      (operation) => call.capabilityId === `connector.${input.connectorId}.${operation}`
    )
  );
}
export function runConnectionAdmission(
  input: BindRunConnectionInput,
  run: RunRecord | null | undefined,
  call: CallRecord | null | undefined,
  attempt: AttemptRecord | null | undefined,
  now: number
): boolean {
  const tool = run?.binding?.tools.find((entry) => entry.capability === call?.capabilityId);
  return Boolean(
    !input.native &&
    run &&
    call &&
    attempt &&
    run.binding &&
    isBindingIntact(run.binding) &&
    run.id === input.runId &&
    run.status === 'running' &&
    !run.barrier.active &&
    run.leaseGeneration === input.generation &&
    run.binding.closureDigest === input.bindingDigest &&
    (runDeadlineAt(run) ?? Infinity) > now &&
    call.id === input.callId &&
    call.runId === run.id &&
    call.kind === 'tool' &&
    call.status === 'dispatched' &&
    call.generation === input.generation &&
    (!call.deadlineAt || call.deadlineAt.getTime() > now) &&
    attempt.id === input.attemptId &&
    attempt.runId === run.id &&
    attempt.callId === call.id &&
    attempt.status === 'in-flight' &&
    attempt.generation === input.generation &&
    attempt.leaseExpiresAt.getTime() > now &&
    tool &&
    tool.capabilityVersion === call.capabilityVersion &&
    admitsPermission(input, tool, call) &&
    input.selection.connectionId &&
    (input.selection.kind === 'local' ||
      (input.selection.kind === 'remote' && input.selection.linkId))
  );
}

/** The final in-transaction fence also runs after any database lock wait. */
export function runConnectionFence(
  input: BindRunConnectionInput,
  deadline: number | null,
  sqlite: boolean
) {
  const value = (index: number) => (sqlite ? '?' : `$${index}`);
  const clock = sqlite ? "julianday('now')" : 'clock_timestamp()';
  const time = (column: string) => (sqlite ? `julianday(${column})` : column);
  return {
    sql: `SELECT 1 FROM agent_runs r JOIN agent_calls c ON c.run_id=r.id
      JOIN agent_attempts a ON a.run_id=r.id AND a.call_id=c.id
      WHERE r.id=${value(1)} AND c.id=${value(2)} AND a.id=${value(3)}
        AND r.status='running' AND r.lease_generation=${value(4)}
        AND c.generation=r.lease_generation AND a.generation=r.lease_generation
        AND ${sqlite ? "json_extract(r.barrier,'$.active')=0" : "r.barrier->>'active'='false'"}
        AND ${sqlite ? "json_extract(r.binding,'$.closureDigest')" : "r.binding->>'closureDigest'"}=${value(5)}
        AND c.status='dispatched' AND a.status='in-flight'
        AND ${time('a.lease_expires_at')}>${clock}
        AND (c.deadline_at IS NULL OR ${time('c.deadline_at')}>${clock})
        AND ${time(sqlite ? value(6) : `${value(6)}::timestamptz`)}>${clock}`,
    params: [
      input.runId,
      input.callId,
      input.attemptId,
      input.generation,
      input.bindingDigest,
      new Date(deadline ?? 253402300799000).toISOString()
    ]
  };
}

/** Native callers use their durable correlation, never manufactured legacy rows. */
export function nativeRunConnectionAdmission(
  input: BindRunConnectionInput,
  run: RunRecord,
  snapshot: NativeToolDispatchSnapshot | null
): boolean {
  const ref = input.native;
  const tool = run.binding?.tools.find((entry) => entry.capability === snapshot?.capabilityId);
  return Boolean(
    ref &&
    !input.bundlePermission &&
    !input.account?.scope.installationId &&
    snapshot &&
    ref.runId === input.runId &&
    ref.callId === input.callId &&
    ref.attemptId === input.attemptId &&
    ref.generation === input.generation &&
    ref.bindingDigest === input.bindingDigest &&
    tool?.connector &&
    tool.connector.connectorId === input.connectorId &&
    (tool.connector.storeBinding
      ? input.selection.kind === 'local' &&
        tool.connector.connectionId === input.selection.connectionId
      : tool.connector.connectionId === null) &&
    tool.connector.grantedOperations.some(
      (operation) =>
        tool.capability === `connector.${input.connectorId}.${operation}` &&
        tool.operations.includes(operation)
    ) &&
    input.selection.connectionId &&
    (input.selection.kind === 'local' ||
      (input.selection.kind === 'remote' && input.selection.linkId))
  );
}

export function nativeRunConnectionFence(
  input: BindRunConnectionInput,
  deadline: number | null,
  sqlite: boolean
) {
  const query = nativeToolDispatchQuery(input.native!, sqlite);
  return {
    sql: `${query.sql} AND ${sqlite ? "julianday(?)>julianday('now')" : '$8::timestamptz>clock_timestamp()'}`,
    params: [...query.params, new Date(deadline ?? 253402300799000).toISOString()]
  };
}
