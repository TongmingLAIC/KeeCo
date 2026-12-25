import { recordedResultFacts } from '@keeco/plugins/composition/recorded-results';
import { expect, it, vi } from 'vitest';
import { newEntityId } from '@keeco/ids';
import {
  buildExecutionBinding,
  executionValueDigest,
  modelSemanticDigest,
  type AgentRunService,
  type ExecutionPrincipal,
  type RunRecord,
  type RunStore
} from '@keeco/agent-runtime';
import { createAgentRunSessionExecutionPort } from '@keeco/execution-plane';
import {
  registeredSessionDelegates,
  sessionRuntimeSummaries
} from '../apps/api/src/session-catalog.js';

it('pushes a live resource search down to its delegate provider', async () => {
  const agents = vi.fn(async () => []);
  const skills = vi.fn(async () => ({ data: [], unavailable: [] }));
  const read = registeredSessionDelegates(
    { registerProvider: vi.fn(), list: agents } as unknown as Parameters<
      typeof registeredSessionDelegates
    >[0],
    skills,
    () => null,
    { store: async () => null, pins: () => null }
  );
  const principal: ExecutionPrincipal = {
    tenantId: newEntityId(),
    workspaceId: 'isolated',
    subject: { kind: 'user', id: newEntityId() },
    source: 'http-session',
    delegatedBy: null
  };
  const model = {} as Parameters<typeof sessionRuntimeSummaries>[2];
  await sessionRuntimeSummaries(read, principal, model, 'agent');
  expect(agents).toHaveBeenCalledExactlyOnceWith(principal, undefined, model);
  expect(skills).not.toHaveBeenCalled();
  await sessionRuntimeSummaries(read, principal, model, 'skill');
  expect(agents).toHaveBeenCalledTimes(1);
  expect(skills).toHaveBeenCalledTimes(1);
  await sessionRuntimeSummaries(read, principal, model);
  expect(agents).toHaveBeenCalledTimes(2);
  expect(skills).toHaveBeenCalledTimes(2);
});

it('pins an installed consultation target and limits the child to the parent model without tools', async () => {
  const principal: ExecutionPrincipal = {
    tenantId: newEntityId(),
    workspaceId: 'isolated',
    subject: { kind: 'user', id: newEntityId() },
    source: 'http-session',
    delegatedBy: null
  };
  const route = {
    identifier: 'personal/isolated-model',
    modelCatalogId: null,
    routeId: null,
    providerId: newEntityId(),
    routeProtocol: 'openai.chat',
    upstreamModelId: 'isolated-model',
    providerBaseUrl: 'https://provider.example/v1'
  };
  const model = { ...route, semanticDigest: modelSemanticDigest(route) };
  const tool = (capability: string) => ({
    capability,
    capabilityVersion: '1.0.0',
    plugin: null,
    operations: []
  });
  const skill = {
    kind: 'skill' as const,
    id: newEntityId(),
    skills: [{ skillId: newEntityId(), revisionId: newEntityId() }]
  };
  const binding = buildExecutionBinding({
    principal,
    agent: null,
    model,
    tools: [tool('catalog.consult'), tool('workspace.files.read')],
    skills: [],
    catalogCandidates: [{ kind: skill.kind, id: skill.id, digest: executionValueDigest(skill) }],
    budget: { maxCalls: 5, maxAttemptsPerCall: 1, runDeadlineMs: 60000 },
    targetRequirements: { deploymentTarget: null, networkPolicy: null, sandboxProvider: null },
    compilerVersion: 'execution-binding-compiler/v1'
  });
  const sessionId = newEntityId();
  const parent = {
    id: newEntityId(),
    tenantId: principal.tenantId,
    workspaceId: principal.workspaceId,
    status: 'running',
    barrier: { active: false },
    binding,
    input: { principal, sessionContext: { sessionId, sourceInputSeq: 2 } }
  } as unknown as RunRecord;
  const prepare = vi.fn<AgentRunService['prepareSessionExecution']>().mockResolvedValue({
    outcome: 'resolved',
    binding
  });
  let installed = skill;
  const port = createAgentRunSessionExecutionPort({
    recordedResults: recordedResultFacts,
    runs: { prepareSessionExecution: prepare } as unknown as AgentRunService,
    runStore: {
      getRun: async (id) => (id === parent.id ? parent : null),
      revalidateSessionRun: async () => ({ ok: true })
    } satisfies Pick<RunStore, 'getRun' | 'revalidateSessionRun'>,
    workspaceId: principal.workspaceId,
    nativeTools: ['catalog.consult', 'workspace.files.read'],
    catalogDelegates: async () => [installed]
  });
  const request = {
    idempotencyKey: 'consultation',
    prompt: 'Use only this text.',
    plugins: [],
    actor: { type: 'human' as const, id: principal.subject.id, authorityCeiling: principal },
    sessionId,
    parentRunId: parent.id,
    catalogTarget: { kind: skill.kind, id: skill.id }
  };
  const result = await port.preflight(request);
  expect(result).toMatchObject({
    ok: true,
    executionBinding: { model, tools: [], catalogConsultation: true }
  });
  if (result.ok) expect(result.executionBinding).not.toHaveProperty('catalogCandidates');
  expect(prepare).toHaveBeenCalledWith(
    expect.objectContaining({ tools: [], modelPreference: model.identifier }),
    expect.objectContaining({
      skills: skill.skills,
      catalogConsultation: true,
      includeConnectionTools: false
    })
  );

  prepare.mockClear();
  installed = { ...skill, skills: [{ ...skill.skills[0]!, revisionId: newEntityId() }] };
  expect(await port.preflight(request)).toEqual({ ok: false, reason: 'catalog_target_changed' });
  expect(prepare).not.toHaveBeenCalled();
  expect(
    await port.preflight({ ...request, catalogTarget: { kind: 'skill', id: newEntityId() } })
  ).toEqual({ ok: false, reason: 'catalog_target_not_admitted' });
});
