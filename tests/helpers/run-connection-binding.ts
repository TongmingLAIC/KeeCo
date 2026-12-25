import { newEntityId } from '@keeco/ids';
import {
  buildExecutionBinding,
  type BoundConnectorTool,
  type CallRecord,
  type DispatchClaim,
  type ExecutionPrincipal,
  type RunStore
} from '@keeco/agent-runtime';
export const principal: ExecutionPrincipal = {
  tenantId: newEntityId(),
  workspaceId: 'default',
  subject: { kind: 'user', id: newEntityId() },
  source: 'http-session',
  delegatedBy: null,
  accountAuthentication: {
    kind: 'account-session',
    accountId: newEntityId(),
    sessionId: newEntityId()
  }
};
export const capability = 'connector.fixture.read';
export async function dispatched(
  store: RunStore,
  claim: (call: CallRecord, now: Date) => Promise<DispatchClaim | null> = (_call, now) =>
    store.claimDispatch({ workerId: 'fixture', leaseTtlMs: 30_000, now }),
  additional: readonly BoundConnectorTool[] = []
) {
  const now = new Date();
  const runId = newEntityId();
  const budget = { maxCalls: 10, maxAttemptsPerCall: 2, runDeadlineMs: 60_000 };
  const binding = buildExecutionBinding({
    principal,
    agent: null,
    model: null,
    tools: [
      {
        capability,
        capabilityVersion: '1.0.0',
        plugin: null,
        operations: ['read'],
        connector: {
          connectorId: 'fixture',
          connectionId: null,
          unbound: true,
          ownerAccountId: null,
          visibility: 'personal',
          accountLabel: null,
          grantedOperations: ['read']
        }
      },
      ...additional.map((connector) => ({
        capability: 'connector.' + connector.connectorId + '.read',
        capabilityVersion: '1.0.0',
        plugin: null,
        operations: ['read'],
        connector
      }))
    ],
    skills: [],
    budget,
    targetRequirements: { networkPolicy: null, deploymentTarget: null, sandboxProvider: null },
    compilerVersion: 'execution-binding-compiler/v1'
  });
  await store.submitRun({
    runId,
    taskId: newEntityId(),
    tenantId: principal.tenantId,
    workspaceId: principal.workspaceId,
    authority: 'isolated',
    idempotencyKey: runId,
    idempotencyDigest: runId,
    prompt: '',
    tools: binding.tools.map((tool) => tool.capability),
    budget,
    binding,
    principal,
    history: null,
    now
  });
  await store.advanceDriver(runId, 0, { status: 'running' }, now);
  const call = await store.createCall({
    runId,
    callId: newEntityId(),
    kind: 'tool',
    capabilityId: capability,
    capabilityVersion: '1.0.0',
    input: {},
    idempotencyKey: newEntityId(),
    sideEffect: 'none',
    deadlineAt: new Date(now.getTime() + 30_000),
    now
  });
  if (call.outcome !== 'created') throw new Error('call fixture failed');
  const dispatched = await claim(call.call, now);
  if (!dispatched) throw new Error('claim fixture failed');
  return dispatched;
}
