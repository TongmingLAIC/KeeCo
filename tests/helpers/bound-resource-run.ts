import { createHash } from 'node:crypto';
import { expect } from 'vitest';
import { PgSessionAdmission } from '@keeco/session';
import { newEntityId } from '@keeco/ids';
import { PgCoreMemoryProvider } from '@keeco/execution-plane';
import {
  buildExecutionBinding,
  createReferenceAssembly,
  projectReferenceAssembly,
  type ExecutionPrincipal
} from '@keeco/agent-runtime';
import { PgRunLedgerPort, SqlRunToolApprovalPort } from '@keeco/plugin-platform';
import { canCommitResource } from '@keeco/plugins/composition/session-policy';
import type { AccountAuthentication } from '@keeco/identity';
import type { cloudCredentialWorld } from './cloud-credentials.js';
import { postgresEngine } from '@keeco/storage';

export async function bindResourceRun(
  w: Awaited<ReturnType<typeof cloudCredentialWorld>>,
  actor: { tenantId: string; userId: string },
  account: AccountAuthentication,
  projectId: string,
  tools: string[],
  maxCalls = 11
) {
  const admission = new PgSessionAdmission(w.pool);
  const draft = await admission.createDraft(actor.tenantId, actor.userId, 60000, new Date());
  const accepted = await admission.accept({
    ...actor,
    workspaceId: 'default',
    actor: { type: 'human', id: actor.userId },
    submissionToken: draft.submissionToken,
    payloadDigest: 'isolated-read-input',
    projectId,
    kind: 'queue',
    content: { text: 'Read permitted resources' },
    attachmentVersionIds: [],
    now: new Date()
  });
  if (accepted.outcome !== 'accepted') throw Error('Input not accepted: ' + accepted.outcome);
  const { sessionId, inputSeq, inputId } = accepted;
  const principal: ExecutionPrincipal = {
    tenantId: actor.tenantId,
    workspaceId: 'default',
    subject: { kind: 'user', id: actor.userId },
    source: 'http-session',
    delegatedBy: null,
    accountAuthentication: account
  };
  const binding = buildExecutionBinding({
    principal,
    agent: null,
    model: null,
    tools: tools.map((capability) => ({
      capability,
      capabilityVersion: '1.0.0',
      plugin: null,
      operations: [capability]
    })),
    skills: [],
    budget: { maxCalls, maxAttemptsPerCall: 1, runDeadlineMs: 600000 },
    targetRequirements: { networkPolicy: null, deploymentTarget: null, sandboxProvider: null },
    compilerVersion: 'execution-binding-compiler/v1'
  });
  const runId = newEntityId();
  await w.runtime.context.executionBinding.withBindingCommitGuard(
    binding,
    () =>
      w.runStore!.submitRun({
        runId,
        taskId: newEntityId(),
        tenantId: actor.tenantId,
        workspaceId: 'default',
        authority: 'test',
        idempotencyKey: runId,
        idempotencyDigest: runId,
        prompt: 'Read permitted resources',
        tools,
        principal,
        history: null,
        executionKind: 'harness',
        binding,
        budget: binding.budget,
        now: new Date(),
        sessionAdmission: { sessionId, inputId, role: 'root', stopEpoch: 0 },
        sessionContext: {
          sessionId,
          sourceInputSeq: inputSeq,
          policyRevision: 0,
          digest: 'test',
          sections: []
        }
      }),
    { newAdmission: true }
  );
  const ledger = new PgRunLedgerPort(w.pool, { canCommitResource }),
    runtimeSessionId = newEntityId();
  const claimed = await ledger.claimQueuedRun(
    {
      runId,
      runtimeSessionId,
      tenantId: actor.tenantId,
      workspaceId: 'default',
      conversationId: sessionId,
      publicationId: 'test',
      generationId: 'test',
      createdAt: new Date().toISOString()
    },
    { leaseMs: 300000 }
  );
  expect(claimed).toMatchObject({ claimed: true });
  const ownership = (await ledger.resolveRunForSession(runtimeSessionId))!;
  const run = (await w.runStore!.getRun(runId))!;
  const digest = run.binding!.closureDigest;
  // A recovered write must use the original proposal's memory, never a fresh read after takeover.
  const memoryContext = async () => {
    const memory = new PgCoreMemoryProvider(w.pool);
    const request = { ...actor, runId, sessionId };
    const body = await memory.readMaterials(request);
    const policy = await memory.writePolicy(request);
    const assembly = createReferenceAssembly(request, [
      { id: 'keeco.core-memory', version: '2', content: JSON.stringify(body) },
      { id: 'keeco.memory-write-policy', version: '1', content: JSON.stringify(policy) }
    ]);
    const text = projectReferenceAssembly(request, assembly)
      .transcript.map((entry) => entry.content)
      .join('\n\n');
    return { sections: [{ name: 'keeco-context:references', text }], policy };
  };
  const dispatch = async (
    capability: string,
    args: Record<string, unknown>,
    atomicResource = false
  ) => {
    const holder = (await ledger.resolveRunForSession(runtimeSessionId))!;
    const current = (await w.runStore!.getRun(runId))!;
    const snapshot = capability === 'memory.write' ? await memoryContext() : undefined;
    const callId = newEntityId();
    const native = {
      kind: 'native-tool' as const,
      runId,
      callId: 'tool:' + callId,
      attemptId: newEntityId(),
      runtimeSessionId,
      writerFence: holder.writerFence,
      bindingDigest: digest,
      generation: current.leaseGeneration
    };
    const def = w.runtime.harness.capabilityCatalog
      .list(capability)
      .find((d) => d.id === capability)!;
    const intent = {
      executionPin: binding.tools.find((t) => t.capability === capability)!,
      arguments: args,
      ...(atomicResource ? { resourceCommit: 'pg-atomic-v1' as const } : {}),
      sideEffect: def.sideEffect,
      schemaDigest:
        'sha256:' + createHash('sha256').update(JSON.stringify(def.schema)).digest('hex')
    };
    expect(
      await ledger.beginDispatch({
        ownership: holder,
        kind: 'tool',
        providerOrTool: capability,
        callId: native.callId,
        attemptId: native.attemptId,
        intent
      })
    ).toMatchObject({ state: 'new' });
    const approvals = new SqlRunToolApprovalPort(postgresEngine(w.pool));
    const argumentsDigest = createHash('sha256').update(JSON.stringify(args)).digest('hex');
    await approvals.recordPendingApproval({
      runId,
      runtimeSessionId,
      callId,
      toolName: capability,
      argumentsJson: JSON.stringify(args),
      argumentsDigest,
      reason: 'Isolated resource operation',
      writerFence: holder.writerFence,
      expiresAt: new Date(Date.now() + 300000)
    });
    expect(
      (
        await approvals.decideApproval({
          runId,
          callId,
          requestDigest: argumentsDigest,
          decision: 'approved',
          decidedBy: actor.userId,
          now: new Date()
        })
      ).outcome
    ).toBe('decided');
    return { capability, args, callId, native, ...(snapshot ? { snapshot } : {}) };
  };
  return { accepted, sessionId, runId, run, digest, dispatch, ledger, runtimeSessionId, ownership };
}
