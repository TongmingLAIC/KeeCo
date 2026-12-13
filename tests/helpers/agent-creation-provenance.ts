import { expect } from 'vitest';
import { createHash } from 'node:crypto';
import { z } from 'zod';
import { newEntityId } from '@keeco/ids';
import {
  buildExecutionBinding,
  modelFacingToolSchema,
  type ExecutionPrincipal,
  type RunStore
} from '@keeco/agent-runtime';
import type { RunLedgerPort } from '@keeco/harness';
import type { NativeToolDispatchReference } from '@keeco/contracts';
import {
  createAgentCreationProvenanceReader,
  createRunPrincipalReader
} from '@keeco/execution-plane';
import { agentCreationArgumentsSchema } from '@keeco/plugins/agents';

export function creationAccountPrincipal(): ExecutionPrincipal {
  return {
    tenantId: newEntityId(),
    workspaceId: 'personal',
    subject: { kind: 'user', id: newEntityId() },
    source: 'http-session',
    delegatedBy: null,
    accountAuthentication: {
      kind: 'account-session',
      accountId: newEntityId(),
      sessionId: newEntityId()
    }
  };
}

/** Seeds the real run, binding and dispatch authorities; no model is replaced or called. */
export async function seedAgentCreationDispatch(
  store: RunStore,
  ledger: RunLedgerPort,
  options: {
    legacy?: boolean;
    principal?: ExecutionPrincipal;
    displayName?: string;
    runtimeCallIds?: boolean;
  } = {}
) {
  const seeded = await seedToolCreationDispatch(store, ledger, {
    ...options,
    capability: 'agent-authoring.create',
    args: { displayName: options.displayName ?? 'Ledger-created agent' },
    schema: agentCreationArgumentsSchema
  });
  return {
    ...seeded,
    creation: createAgentCreationProvenanceReader({
      store,
      principalOf: seeded.identity.principalOf
    })
  };
}

export async function seedToolCreationDispatch<T extends Record<string, unknown>>(
  store: RunStore,
  ledger: RunLedgerPort,
  options: {
    capability: string;
    args: T;
    schema: z.ZodObject;
    legacy?: boolean;
    runtimeCallIds?: boolean;
    principal?: ExecutionPrincipal;
  }
) {
  const principal = options.principal ?? creationAccountPrincipal();
  const capability = options.capability;
  const args = options.args;
  const budget = { maxCalls: 10, maxAttemptsPerCall: 2, runDeadlineMs: 300_000 };
  const binding = buildExecutionBinding({
    principal,
    agent: null,
    model: null,
    skills: [],
    budget,
    tools: [{ capability, capabilityVersion: '1.0.0', plugin: null, operations: ['create'] }],
    targetRequirements: { networkPolicy: null, deploymentTarget: null, sandboxProvider: null },
    compilerVersion: 'execution-binding-compiler/v1'
  });
  const runId = newEntityId();
  await store.submitRun({
    runId,
    taskId: newEntityId(),
    tenantId: principal.tenantId,
    workspaceId: principal.workspaceId,
    authority: 'isolated',
    idempotencyKey: runId,
    idempotencyDigest: runId,
    prompt: '',
    tools: [capability],
    budget,
    binding,
    principal,
    history: null,
    ...(!options.legacy ? { executionKind: 'harness' as const } : {}),
    now: new Date()
  });
  let proofActive = true;
  const identity = {
    principalOf: createRunPrincipalReader({
      store,
      hostAuthority: principal.localOwnerAuthentication ? 'device' : 'account',
      proofActive: async () => proofActive
    })
  };
  const shared = {
    store,
    ledger,
    principal,
    args,
    capability,
    binding,
    runId,
    identity,
    revokeProof: () => {
      proofActive = false;
    }
  };
  if (options.legacy) {
    const now = new Date();
    await store.advanceDriver(runId, 0, { status: 'running' }, now);
    const call = await store.createCall({
      runId,
      callId: newEntityId(),
      kind: 'tool',
      capabilityId: capability,
      capabilityVersion: '1.0.0',
      input: args,
      idempotencyKey: newEntityId(),
      sideEffect: 'idempotent',
      deadlineAt: new Date(now.getTime() + 60_000),
      approvalVerdict: { kind: 'ask', reason: 'operation-confirmation' },
      now
    });
    expect(call.outcome).toBe('created');
    if (call.outcome !== 'created' || !call.call.approval)
      throw new Error('Missing creation approval');
    expect(
      await store.decideApproval({
        runId,
        callId: call.call.id,
        requestDigest: call.call.approval.requestDigest,
        decision: 'approved',
        principal,
        now
      })
    ).toMatchObject({ outcome: 'decided' });
    const claim = await store.claimDispatch({
      workerId: 'isolated-creation',
      leaseTtlMs: 60_000,
      now
    });
    if (!claim) throw new Error('Missing creation dispatch');
    return {
      ...shared,
      run: claim.run,
      dispatch: { callId: claim.call.id, attemptId: claim.attempt.id },
      native: null
    };
  }
  const runtimeSessionId = newEntityId();
  expect(
    (
      await ledger.claimQueuedRun(
        {
          runId,
          runtimeSessionId,
          tenantId: principal.tenantId,
          workspaceId: principal.workspaceId,
          conversationId: newEntityId(),
          publicationId: 'isolated',
          generationId: 'isolated-generation',
          createdAt: new Date().toISOString()
        },
        { leaseMs: 60_000 }
      )
    ).claimed
  ).toBe(true);
  const ownership = await ledger.resolveRunForSession(runtimeSessionId);
  const run = await store.getRun(runId);
  if (!ownership || !run) throw new Error('Missing creation ownership');
  const runtimeCallId = newEntityId();
  const reference: NativeToolDispatchReference = {
    kind: 'native-tool',
    runId,
    runtimeSessionId,
    writerFence: ownership.writerFence,
    generation: run.leaseGeneration,
    bindingDigest: binding.closureDigest,
    callId: `tool:${runtimeCallId}`,
    attemptId: options.runtimeCallIds ? `tool:${runId}:${runtimeCallId}` : newEntityId()
  };
  expect(
    await ledger.beginDispatch({
      ownership,
      callId: reference.callId,
      attemptId: reference.attemptId,
      providerOrTool: capability,
      kind: 'tool',
      intent: {
        executionPin: { capability },
        arguments: args,
        sideEffect: 'idempotent',
        schemaDigest:
          'sha256:' +
          createHash('sha256')
            .update(
              JSON.stringify(
                modelFacingToolSchema(
                  {
                    ...z.toJSONSchema(options.schema, { io: 'input' }),
                    additionalProperties: false
                  },
                  binding.tools[0]!
                )
              )
            )
            .digest('hex')
      }
    })
  ).toMatchObject({ state: 'new' });
  return {
    ...shared,
    run,
    dispatch: {
      callId: options.runtimeCallIds ? runtimeCallId : reference.callId,
      native: reference
    },
    native: { reference, ownership }
  };
}
