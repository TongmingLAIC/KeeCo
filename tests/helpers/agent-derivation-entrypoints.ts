import { expect, vi } from 'vitest';
import { newEntityId } from '@keeco/ids';
import type { RunStore } from '@keeco/agent-runtime';
import type { RunLedgerPort } from '@keeco/harness';
import {
  AgentAuthoringService,
  AgentLifecycleService,
  NativeAgentBuildService,
  AgentAdmissionService,
  CandidateConfigurationService,
  CandidatePluginResolutionService,
  type AgentPlatformStore
} from '@keeco/agent-platform';
import {
  agentAuthoringTools,
  agentCreationArgumentsSchema,
  agentCreationArgumentsWithoutSourceSchema
} from '@keeco/plugins/agents';
import {
  createAgentCreationProvenanceReader,
  createCreatorAgentOriginReader
} from '@keeco/execution-plane';
import {
  CreatorService,
  CreatorRegistry,
  type CreatorStore,
  type CreatorActor,
  type CreatorCreationContext
} from '@keeco/creator-runtime';
import { agentCreatorContribution, createCreatorAgentDomain } from '@keeco/agent-creator';
import type { Principal } from '@keeco/contracts';
import { seedDerivation } from './agent-derivation-source.js';
import { creationAccountPrincipal, seedToolCreationDispatch } from './agent-creation-provenance.js';

/** Real native/ledger dispatch and domain stores; no model call is involved. */
export async function nativeDerivationContract(
  runs: RunStore,
  ledger: RunLedgerPort,
  agents: AgentPlatformStore,
  legacy: boolean
) {
  const h = await seedDerivation(agents);
  const originalAccount = creationAccountPrincipal();
  if (originalAccount.accountAuthentication?.kind !== 'account-session')
    throw new Error('Account fixture required');
  const account = {
    ...originalAccount,
    tenantId: h.scope.tenantId,
    subject: { ...originalAccount.subject, id: h.actor.userId },
    accountAuthentication: {
      ...originalAccount.accountAuthentication,
      accountId: h.principal.accountId
    }
  };
  const f = await seedToolCreationDispatch(runs, ledger, {
    capability: 'agent-authoring.create',
    schema: agentCreationArgumentsSchema,
    legacy,
    principal: account,
    args: {
      displayName: 'Derived by native tool',
      spec: h.input.spec,
      sourceCandidate: h.input.sourceCandidate
    }
  });
  let permitted = true;
  const author = new AgentAuthoringService(
    agents,
    () => new Date(),
    async (principal, resource) =>
      permitted &&
      principal.kind === 'agent-run' &&
      principal.runId === f.runId &&
      resource.id === h.agent.id
  );
  const creation = createAgentCreationProvenanceReader({
    store: runs,
    principalOf: f.identity.principalOf
  });
  const tool = agentAuthoringTools({
    agents: author,
    creation,
    actor: async () => ({ tenantId: h.scope.tenantId, actor: h.actor.userId })
  }).find((t) => t.id === 'agent-authoring.create')!;
  await tool.run(f.args, f.run, undefined, f.dispatch);
  const created = (await agents.findAgentByIdempotencyKey(
    h.scope.tenantId,
    `system-authoring:${f.runId}:${f.dispatch.callId}`
  ))!;
  expect(created).toBeDefined();
  expect(
    (await agents.getDraft(h.scope.tenantId, created.id))?.sourceEvidence?.derivations
  ).toEqual([
    {
      agentId: h.agent.id,
      candidateId: h.candidate.id,
      candidateDigest: h.candidate.candidateDigest
    }
  ]);
  expect((await agents.getCreationEvidence(h.scope.tenantId, created.id))?.creator.id).toBe(
    h.principal.accountId
  );
  await expect(
    tool.run(
      { ...f.args, sourceCandidate: { ...f.args.sourceCandidate, id: newEntityId() } },
      f.run,
      undefined,
      f.dispatch
    )
  ).rejects.toThrow();
  await expect(
    tool.run({ displayName: f.args.displayName, spec: f.args.spec }, f.run, undefined, f.dispatch)
  ).rejects.toThrow();
  permitted = false;
  await expect(tool.run(f.args, f.run, undefined, f.dispatch)).rejects.toMatchObject({
    code: 'agent_derivation_forbidden'
  });
  expect(await agents.listAgents(h.scope.tenantId)).toHaveLength(2);
  if (!legacy) {
    const old = await seedToolCreationDispatch(runs, ledger, {
      capability: 'agent-authoring.create',
      schema: agentCreationArgumentsWithoutSourceSchema,
      principal: account,
      args: { displayName: 'Already bound before source support' }
    });
    const oldTool = agentAuthoringTools({
      agents: author,
      creation: createAgentCreationProvenanceReader({
        store: runs,
        principalOf: old.identity.principalOf
      }),
      actor: async () => ({ tenantId: h.scope.tenantId, actor: h.actor.userId })
    }).find((t) => t.id === 'agent-authoring.create')!;
    await oldTool.run(old.args, old.run, undefined, old.dispatch);
    await expect(
      oldTool.run(
        { ...old.args, sourceCandidate: h.input.sourceCandidate },
        old.run,
        undefined,
        old.dispatch
      )
    ).rejects.toThrow();
    expect(await agents.listAgents(h.scope.tenantId)).toHaveLength(3);
    const invalid = await seedToolCreationDispatch(runs, ledger, {
      capability: 'agent-authoring.create',
      schema: agentCreationArgumentsWithoutSourceSchema,
      principal: account,
      args: f.args
    });
    await expect(
      createAgentCreationProvenanceReader({
        store: runs,
        principalOf: invalid.identity.principalOf
      })({
        run: invalid.run,
        arguments: invalid.args,
        dispatch: invalid.dispatch
      })
    ).rejects.toThrow('agent_creation_execution_unverifiable:schema');
  }
  const beforeCancellation = await agents.listAgents(h.scope.tenantId);
  // Display-name uniqueness: the cancelled dispatch must pass the name gate
  // to reach the cancel fence, so it carries fresh names of its own.
  const cancelledSpec = {
    ...h.input.spec,
    metadata: { ...h.input.spec.metadata, name: 'Cancelled derivative' }
  };
  const cancelled = await seedToolCreationDispatch(runs, ledger, {
    capability: 'agent-authoring.create',
    schema: agentCreationArgumentsSchema,
    legacy,
    principal: account,
    args: { ...f.args, displayName: 'Cancelled derivative', spec: cancelledSpec }
  });
  let checks = 0;
  const cancelDuringAuthorization = new AgentAuthoringService(
    agents,
    () => new Date(),
    async (principal, resource) => {
      if (++checks === 2) await runs.cancelRun(cancelled.runId, new Date());
      return (
        principal.kind === 'agent-run' &&
        principal.runId === cancelled.runId &&
        resource.id === h.agent.id
      );
    }
  );
  const cancelledTool = agentAuthoringTools({
    agents: cancelDuringAuthorization,
    creation: createAgentCreationProvenanceReader({
      store: runs,
      principalOf: cancelled.identity.principalOf
    }),
    actor: async () => ({ tenantId: h.scope.tenantId, actor: h.actor.userId })
  }).find((t) => t.id === 'agent-authoring.create')!;
  await expect(
    cancelledTool.run(cancelled.args, cancelled.run, undefined, cancelled.dispatch)
  ).rejects.toThrow('agent_creation_execution_unverifiable');
  expect(await agents.listAgents(h.scope.tenantId)).toEqual(beforeCancellation);
  return { tenantId: h.scope.tenantId, agentId: created.id, source: h.input.sourceCandidate };
}

export async function creatorDerivationContract(jobs: CreatorStore, agents: AgentPlatformStore) {
  const h = await seedDerivation(agents);
  const actor: CreatorActor = { ...h.actor, sessionId: newEntityId() };
  let current: Principal | null = h.principal;
  let permitted = true;
  let changeDuringAuthorization = false,
    sourceChecks = 0;
  const authorize = async (who: CreatorActor) => {
    if (
      who.tenantId !== actor.tenantId ||
      who.userId !== actor.userId ||
      who.sessionId !== actor.sessionId
    )
      throw new Error('wrong creator actor');
  };
  const domain = createCreatorAgentDomain({
    agents: new AgentAuthoringService(
      agents,
      () => new Date(),
      async (principal, resource) => {
        if (changeDuringAuthorization && ++sourceChecks === 2)
          current = { ...h.principal, accountId: newEntityId() };
        return (
          permitted &&
          principal.kind === 'account' &&
          principal.accountId === h.principal.accountId &&
          resource.id === h.agent.id
        );
      }
    ),
    creationOrigin: createCreatorAgentOriginReader(jobs, authorize, async () => current),
    lifecycle: new AgentLifecycleService(agents),
    build: new NativeAgentBuildService(agents, async () => true),
    admission: new AgentAdmissionService(
      agents,
      new CandidateConfigurationService(agents),
      async () => true
    ),
    plugins: new CandidatePluginResolutionService(agents),
    authorize,
    resources: { resolve: async () => ({ plugins: [], skills: [] }), validate: async () => {} },
    test: async () => {
      throw new Error('No model execution in provenance test');
    },
    verifySkillPublication: async () => {
      throw new Error('No publication in provenance test');
    }
  });
  const registry = new CreatorRegistry();
  registry.register(agentCreatorContribution());
  const creator = new CreatorService({
    registry,
    store: jobs,
    authorize,
    domains: { agent: domain, skill: domain }
  });
  const creation: CreatorCreationContext = {
    subject: {
      scope: h.actor,
      creator: { kind: 'account', id: h.principal.accountId },
      deviceId: null
    },
    source: { kind: 'host' },
    assertCurrent: async () => {}
  };
  const input = {
    name: 'Derived Creator',
    description: '',
    instruction: 'Adapt the authorized source',
    sourceCandidate: h.input.sourceCandidate,
    examples: [{ input: 'hello', expectation: 'help' }]
  };
  const job = await creator.create(
    actor,
    'agent-creator',
    input,
    'derived-creator',
    undefined,
    undefined,
    creation
  );
  const draft = job.artifacts[0]!.draft;
  expect(job.input['sourceCandidate']).toEqual(h.input.sourceCandidate);
  expect(JSON.stringify(await jobs.get(actor, job.id))).not.toContain(h.principal.proof.sessionId);
  expect(job.artifacts[0]!.content?.['sourceCandidate']).toEqual(h.input.sourceCandidate);
  expect(
    (await agents.getDraft(h.scope.tenantId, draft.entityId))?.sourceEvidence?.derivations
  ).toEqual([
    {
      agentId: h.agent.id,
      candidateId: h.candidate.id,
      candidateDigest: h.candidate.candidateDigest
    }
  ]);
  expect((await agents.getCreationEvidence(h.scope.tenantId, draft.entityId))?.schemaVersion).toBe(
    3
  );
  const changed = await creator.revise(actor, job.id, job.version, {
    ...input,
    instruction: 'Keep the upstream while revising'
  });
  expect(
    (await agents.getDraft(h.scope.tenantId, draft.entityId))?.sourceEvidence?.derivations?.[0]
      ?.candidateId
  ).toBe(h.candidate.id);
  const { sourceCandidate: _source, ...withoutSource } = input;
  await expect(creator.revise(actor, job.id, changed.version, withoutSource)).rejects.toThrow(
    'creator_source_changed'
  );
  await expect(
    creator.create(
      actor,
      'agent-creator',
      {
        ...input,
        target: { agentId: h.agent.id, expectedDraftVersion: 1 }
      },
      'source-is-not-a-target',
      undefined,
      undefined,
      creation
    )
  ).rejects.toMatchObject({ code: 'creator_source_target_conflict' });
  current = { ...h.principal, accountId: newEntityId() };
  await expect(
    creator.create(
      actor,
      'agent-creator',
      input,
      'wrong-current-subject',
      undefined,
      undefined,
      creation
    )
  ).rejects.toThrow('Current source subject does not match Creator origin');
  current = null;
  await expect(
    creator.create(
      actor,
      'agent-creator',
      input,
      'missing-current-subject',
      undefined,
      undefined,
      creation
    )
  ).rejects.toThrow('creator_current_principal_unavailable');
  current = h.principal;
  permitted = false;
  await expect(
    creator.create(actor, 'agent-creator', input, 'revoked-source', undefined, undefined, creation)
  ).rejects.toMatchObject({ code: 'agent_derivation_forbidden' });
  expect(await agents.listAgents(h.scope.tenantId)).toHaveLength(2);
  await expect(
    creator.create(actor, 'agent-creator', input, 'legacy-no-creation-root')
  ).rejects.toMatchObject({ code: 'agent_derivation_forbidden' });
  permitted = true;
  const save = domain.save.bind(domain);
  const interrupted = vi.spyOn(domain, 'save').mockImplementationOnce(async (value) => {
    await save(value);
    throw new Error('after source commit');
  });
  try {
    await expect(
      creator.create(
        actor,
        'agent-creator',
        // Display-name uniqueness: this attempt reaches the store, so it
        // needs a name of its own.
        { ...input, name: 'Interrupted derived creator' },
        'interrupted-derived',
        undefined,
        undefined,
        creation
      )
    ).rejects.toThrow('after source commit');
  } finally {
    interrupted.mockRestore();
  }
  const incomplete = (await jobs.list(actor)).find((j) => j.requestKey === 'interrupted-derived')!;
  expect(incomplete.activeStep?.draft?.content['sourceCandidate']).toEqual(h.input.sourceCandidate);
  const before = await agents.listAgents(h.scope.tenantId);
  permitted = false;
  current = null;
  await creator.cancel(actor, incomplete.id);
  const getDraft = agents.getDraft.bind(agents);
  const missingSource = vi.spyOn(agents, 'getDraft').mockImplementation(async (tenantId, id) => {
    const draft = await getDraft(tenantId, id);
    if (!draft) return null;
    const { sourceEvidence: _sourceEvidence, ...without } = draft;
    return without;
  });
  try {
    const unrecovered = await creator.get(actor, incomplete.id);
    expect(unrecovered.activeStep?.kind).toBe('draft');
    expect(unrecovered.artifacts).toHaveLength(0);
    expect(unrecovered.failure).toBe('creator_source_changed');
  } finally {
    missingSource.mockRestore();
  }
  const recovered = await creator.get(actor, incomplete.id);
  expect(recovered.activeStep).toBeUndefined();
  expect(recovered.artifacts[0]?.content?.['sourceCandidate']).toEqual(h.input.sourceCandidate);
  expect(
    (await agents.getDraft(h.scope.tenantId, recovered.artifacts[0]!.draft.entityId))
      ?.sourceEvidence?.derivations?.[0]?.candidateId
  ).toBe(h.candidate.id);
  expect(await agents.listAgents(h.scope.tenantId)).toEqual(before);
  permitted = true;
  current = h.principal;
  changeDuringAuthorization = true;
  await expect(
    // Display-name uniqueness: the gate runs before the drift check, so this
    // attempt carries its own name.
    creator.create(
      actor,
      'agent-creator',
      { ...input, name: 'Drifted derived creator' },
      'identity-drift',
      undefined,
      undefined,
      creation
    )
  ).rejects.toThrow('Current source identity changed during authorization');
  expect(await agents.listAgents(h.scope.tenantId)).toEqual(before);
  return { actor, jobId: job.id, agentId: draft.entityId, source: h.input.sourceCandidate };
}
