import type { BusinessOperationDeclaration } from '@keeco/contracts';
import { newEntityId } from '@keeco/ids';
import { createTableSql, defineTable, type StorageTransaction } from '@keeco/storage/driver';
import {
  executionValueDigest,
  isBindingIntact,
  type ExecutionBinding
} from '../execution/binding.js';

const text = { type: 'text' } as const;
const optional = { type: 'text', nullable: true } as const;
const timestamp = { type: 'timestamp' } as const;
const table = defineTable({
  name: 'agent_business_operations',
  columns: {
    operation_id: text,
    source: text,
    run_id: text,
    call_id: text,
    attempt_id: optional,
    tool: text,
    actor_id: text,
    owner_scope: text,
    conflict_key: text,
    provider_binding: text,
    input_digest: text,
    intent_digest: text,
    check_tool: optional,
    state: text,
    related_id: optional,
    prepared_at: timestamp,
    dispatched_at: { ...timestamp, nullable: true },
    review_at: { ...timestamp, nullable: true },
    decided_at: { ...timestamp, nullable: true },
    evidence: optional
  },
  indexes: [
    { name: 'agent_operation_identity', columns: ['operation_id'], unique: true },
    { name: 'agent_operation_call', columns: ['run_id', 'call_id', 'source'], unique: true },
    { name: 'agent_operation_conflict', columns: ['owner_scope', 'conflict_key', 'state'] },
    { name: 'agent_operation_origin', columns: ['related_id'] }
  ]
});
export const businessOperationsSchema = () =>
  createTableSql(table, () => 'TEXT').map((sql) => ({ sql }));

export interface BusinessOperationInput {
  runId: string;
  callId: string;
  tool: string;
  capability: string;
  operation?: string;
  arguments: Record<string, unknown>;
  declaration?: BusinessOperationDeclaration;
  resolvedConnectionId?: string;
  source: 'native' | 'workflow';
}
interface OperationRef {
  operationId: string;
  inputDigest: string;
}
type Claim = {
  state: 'new' | 'blocked' | 'applied' | 'confirmation-required';
  operationId?: string;
  inputDigest?: string;
};
export type BusinessOperationProof = OperationRef &
  (
    | { status: 'applied'; postconditionsVerified: true }
    | { status: 'not_applied'; noLateEffect: true }
  );

async function identity(tx: StorageTransaction, input: BusinessOperationInput) {
  const row = (
    await tx.query(
      `SELECT tenant_id, workspace_id, binding, CAST(input -> 'principal' AS TEXT) AS principal,
            CAST(input -> 'enterpriseMembership' AS TEXT) AS membership
       FROM agent_runs WHERE id = ?`,
      [input.runId]
    )
  ).rows[0];
  if (!row?.['binding']) return;
  const binding = JSON.parse(String(row['binding'])) as ExecutionBinding;
  if (!isBindingIntact(binding)) return;
  const principal = binding.principal;
  if (
    principal.tenantId !== row['tenant_id'] ||
    principal.workspaceId !== row['workspace_id'] ||
    !row['principal'] ||
    executionValueDigest(principal) !== executionValueDigest(JSON.parse(String(row['principal'])))
  )
    return;
  const membership = row['membership']
    ? (JSON.parse(String(row['membership'])) as { accountId: string } | null)
    : null;
  const account = principal.accountAuthentication?.accountId ?? membership?.accountId;
  const local = principal.localOwnerAuthentication?.ownerId;
  const actor = account ?? local;
  if (!actor || (account && local) || (membership && membership.accountId !== account)) return;
  const tool = binding.tools.find(
    (t) =>
      t.capability === input.capability &&
      (!input.operation || t.operations.includes(input.operation))
  );
  if (!tool) return;
  const connector = tool.connector;
  if (connector?.unbound && !input.resolvedConnectionId) return 'unbound' as const;
  const connectionId = connector?.connectionId ?? input.resolvedConnectionId ?? null;
  const owner =
    connector?.visibility === 'organization'
      ? ['organization', connector.ownerAccountId, connectionId]
      : [account ? 'account' : 'local-owner', actor];
  const provider = [
    tool.plugin?.installationId ?? null,
    tool.plugin?.provider?.sourceRevisionId ?? null,
    connectionId,
    connector?.storeBinding?.installationId ?? null
  ];
  const ownerScope = executionValueDigest([
    principal.tenantId,
    principal.workspaceId,
    owner,
    provider
  ]);
  const providerBinding = executionValueDigest([
    ownerScope,
    membership,
    tool.plugin?.packageDigest ?? null,
    tool.plugin?.provider?.policyDigest ?? null,
    tool.plugin?.installationControlVersion ?? null,
    connector?.ownerAccountId ?? null,
    connector?.storeBinding ?? null
  ]);
  const operation = input.operation ?? (connector ? input.capability.split('.').at(-1) : null);
  const inputDigest = executionValueDigest(input.arguments);
  const declaration = input.declaration;
  const object = declaration?.objectFields.map((field) => {
    const value = Object.hasOwn(input.arguments, field) ? input.arguments[field] : undefined;
    if (
      (typeof value !== 'string' && typeof value !== 'number') ||
      (typeof value === 'string' && !value.trim())
    )
      throw new Error('business_operation_object_missing');
    return [field, typeof value === 'string' ? value.trim().normalize('NFC') : value];
  });
  const conflictKey = executionValueDigest(
    declaration
      ? ['resource', declaration.scope, object]
      : ['request', input.capability, operation, inputDigest]
  );
  const intentDigest = executionValueDigest([
    actor,
    providerBinding,
    conflictKey,
    input.capability,
    operation,
    inputDigest,
    declaration ?? null
  ]);
  return { actor, ownerScope, providerBinding, conflictKey, inputDigest, intentDigest };
}

type Identity = Exclude<Awaited<ReturnType<typeof identity>>, undefined | 'unbound'>;
async function register(tx: StorageTransaction, input: BusinessOperationInput, id: Identity) {
  const { actor, ownerScope, providerBinding, conflictKey, inputDigest, intentDigest } = id;
  await tx.query(
    `INSERT INTO agent_business_operations
    (operation_id,source,run_id,call_id,tool,actor_id,owner_scope,conflict_key,provider_binding,
     input_digest,intent_digest,check_tool,state,prepared_at)
   VALUES (?,?,?,?,?,?,?,?,?,?,?,?,'prepared',?) ON CONFLICT(run_id,call_id,source) DO NOTHING`,
    [
      newEntityId(),
      input.source,
      input.runId,
      input.callId,
      input.tool,
      actor,
      ownerScope,
      conflictKey,
      providerBinding,
      inputDigest,
      intentDigest,
      input.declaration?.checkTool ?? null,
      await tx.now()
    ]
  );
  const row = (
    await tx.query(
      `SELECT operation_id,intent_digest FROM agent_business_operations
     WHERE run_id=? AND call_id=? AND source=?`,
      [input.runId, input.callId, input.source]
    )
  ).rows[0];
  if (row?.['intent_digest'] !== intentDigest)
    throw new Error('business_operation_identity_changed');
  return { operationId: String(row['operation_id']), inputDigest };
}

export async function prepareBusinessOperation(
  tx: StorageTransaction,
  input: BusinessOperationInput
) {
  if (input.declaration?.check) return;
  const id = await identity(tx, input);
  if (id === 'unbound') return;
  if (!id) {
    if (input.declaration) throw new Error('business_operation_owner_required');
    return;
  }
  const registered = await register(tx, input, id);
  if (!input.declaration?.checkTool || input.source !== 'native') return registered;
  const prior = await conflict(tx, id);
  if (prior?.['state'] !== 'applied' || prior['intent_digest'] === id.intentDigest)
    return registered;
  await tx.query(
    `UPDATE agent_business_operations SET related_id=?
    WHERE operation_id=? AND state='prepared' AND related_id IS NULL`,
    [prior['operation_id']!, registered.operationId]
  );
  return { ...registered, confirmNew: true };
}

async function conflict(tx: StorageTransaction, { ownerScope, conflictKey }: Identity) {
  return (
    await tx.query(
      `SELECT operation_id,actor_id,state,provider_binding,check_tool,input_digest,intent_digest,run_id
    FROM agent_business_operations WHERE owner_scope=? AND conflict_key=?
      AND state IN ('in-flight','unknown','applied')
    ORDER BY CASE WHEN state='applied' THEN 1 ELSE 0 END, decided_at DESC, operation_id DESC LIMIT 1`,
      [ownerScope, conflictKey]
    )
  ).rows[0];
}

export async function claimBusinessOperation(
  tx: StorageTransaction,
  input: BusinessOperationInput & { attemptId: string }
): Promise<Claim> {
  const id = await identity(tx, input);
  if (id === 'unbound') return { state: 'new' };
  if (!id) return { state: input.declaration ? 'blocked' : 'new' };
  const { actor, ownerScope, conflictKey, providerBinding } = id;
  const check = input.declaration?.check;
  await tx.lock('business-operation/' + executionValueDigest([ownerScope, conflictKey]));
  const prior = await conflict(tx, id);
  const previous = prior ? String(prior['operation_id']) : null;
  if (
    check &&
    (!prior ||
      (prior['state'] !== 'unknown' && prior['state'] !== 'in-flight') ||
      prior['actor_id'] !== actor ||
      prior['provider_binding'] !== providerBinding ||
      prior['check_tool'] !== input.declaration?.checkTool)
  )
    return { state: 'new' };
  const registered = await register(tx, input, id);
  const applied = prior?.['state'] === 'applied';
  const duplicate =
    applied &&
    !!input.declaration &&
    prior['intent_digest'] === id.intentDigest &&
    (prior['run_id'] === input.runId || !!input.declaration.checkTool);
  if (applied && input.declaration?.checkTool && !duplicate) {
    // Approval for one observed effect cannot cover another one committed while the card was open.
    const consent =
      input.source === 'native' &&
      (
        await tx.query(
          `SELECT 1 FROM agent_business_operations b JOIN agent_run_tool_approvals a ON a.run_id=b.run_id
       WHERE b.operation_id=? AND b.related_id=? AND a.call_id=? AND a.tool_name=?
         AND a.status='approved' AND a.reason='mandatory-confirmation'
         AND a.decided_by IS NOT NULL AND a.decided_by NOT LIKE 'policy:%'`,
          [registered.operationId, previous, input.callId.slice(5), input.tool]
        )
      ).rows.length;
    if (!consent) return { state: 'confirmation-required' };
  }
  const blocked = !!prior && !check && !applied;
  const state = check ? 'checking' : blocked ? 'blocked' : duplicate ? 'reused' : 'in-flight';
  const now = await tx.now();
  const result = await tx.query(
    `UPDATE agent_business_operations
    SET state=?,attempt_id=?,related_id=?,dispatched_at=?,review_at=?
    WHERE operation_id=? AND (state='prepared' OR (state IN ('checking','checked') AND attempt_id<>? AND ?='checking'))`,
    [
      state,
      input.attemptId,
      state === 'in-flight' ? null : previous,
      blocked || duplicate ? null : now,
      new Date(Date.parse(now) + 600000).toISOString(),
      registered.operationId,
      input.attemptId,
      state
    ]
  );
  if (result.changes !== 1 || blocked) return { state: 'blocked' };
  if (duplicate) return { state: 'applied' };
  if (check && prior)
    return {
      state: 'new',
      operationId: String(prior['operation_id']),
      inputDigest: String(prior['input_digest'])
    };
  return { state: 'new', ...registered };
}

export async function settleBusinessOperation(
  tx: StorageTransaction,
  input: {
    runId: string;
    callId: string;
    attemptId: string;
    outcome: string;
    proof?: BusinessOperationProof;
    source?: 'native' | 'workflow';
  }
): Promise<void> {
  const now = await tx.now();
  const state =
    input.outcome === 'succeeded'
      ? 'applied'
      : input.outcome === 'external-unknown'
        ? 'unknown'
        : 'not-applied';
  const args = [input.runId, input.callId, input.attemptId, input.source ?? 'workflow'];
  if (input.proof && state === 'applied') {
    const proof = input.proof;
    const applied = proof.status === 'applied' && proof.postconditionsVerified === true;
    if (applied || (proof.status === 'not_applied' && proof.noLateEffect === true)) {
      // During takeover a live sender may still submit. Only positive proof can settle it early.
      await tx.query(
        `UPDATE agent_business_operations SET state=?,decided_at=?,evidence=?
        WHERE operation_id=? AND input_digest=? AND (state='unknown' OR (state='in-flight' AND ?='applied'))
          AND operation_id IN (SELECT related_id FROM agent_business_operations WHERE run_id=? AND call_id=? AND attempt_id=? AND source=? AND state='checking')`,
        [
          applied ? 'applied' : 'not-applied',
          now,
          JSON.stringify({ kind: 'provider', runId: input.runId, callId: input.callId, proof }),
          proof.operationId,
          proof.inputDigest,
          applied ? 'applied' : 'not-applied',
          ...args
        ]
      );
    }
  }
  await tx.query(
    `UPDATE agent_business_operations
    SET state=CASE WHEN state='checking' THEN 'checked' ELSE ? END,decided_at=?
    WHERE run_id=? AND call_id=? AND attempt_id=? AND source=? AND state IN ('in-flight','checking')`,
    [state, state === 'unknown' ? null : now, ...args]
  );
}

export async function listPendingOperations(
  tx: StorageTransaction,
  sessionId: string,
  accountId: string
) {
  await tx.query(
    `UPDATE agent_business_operations SET state='unknown'
     WHERE state='in-flight' AND actor_id=? AND run_id IN
       (SELECT id FROM agent_runs WHERE session_id=? AND status IN ('failed','canceled','succeeded'))`,
    [accountId, sessionId]
  );
  const rows = await tx.query(
    `SELECT o.operation_id,o.run_id,o.tool,o.input_digest,o.dispatched_at,o.review_at,o.state
    FROM agent_business_operations o JOIN agent_runs r ON r.id=o.run_id
    WHERE r.session_id=? AND o.actor_id=? AND o.state IN ('unknown','in-flight')
    ORDER BY o.dispatched_at`,
    [sessionId, accountId]
  );
  return rows.rows.map((row) => ({
    operationId: String(row['operation_id']),
    runId: String(row['run_id']),
    tool: String(row['tool']),
    inputDigest: String(row['input_digest']),
    dispatchedAt: String(row['dispatched_at']),
    reviewAt: String(row['review_at']),
    state: row['state'] as 'unknown' | 'in-flight'
  }));
}

export interface BusinessDisposition {
  operationId: string;
  decision: 'applied' | 'not-applied' | 'release';
  evidence: string;
  acknowledgeRisk?: boolean | undefined;
}
export async function resolvePendingOperation(
  tx: StorageTransaction,
  sessionId: string,
  accountId: string,
  input: BusinessDisposition
) {
  if (
    !input.evidence.trim() ||
    input.evidence.trim().length > 500 ||
    !['applied', 'not-applied', 'release'].includes(input.decision) ||
    (input.decision !== 'applied' && input.acknowledgeRisk !== true)
  )
    return false;
  const evidence = JSON.stringify({
    kind: 'human',
    accountId,
    decision: input.decision,
    evidenceDigest: executionValueDigest(input.evidence.trim()),
    acknowledgeRisk: input.acknowledgeRisk === true
  });
  const match = `operation_id=? AND actor_id=? AND run_id IN (SELECT id FROM agent_runs WHERE session_id=?)`;
  const args = [input.operationId, accountId, sessionId];
  const result = await tx.query(
    `UPDATE agent_business_operations SET state=?,decided_at=?,evidence=?
    WHERE ${match} AND state='unknown'`,
    [input.decision === 'release' ? 'released' : input.decision, await tx.now(), evidence, ...args]
  );
  if (result.changes === 1) return true;
  return (
    (
      await tx.query(`SELECT 1 FROM agent_business_operations WHERE ${match} AND evidence=?`, [
        ...args,
        evidence
      ])
    ).rows.length === 1
  );
}
