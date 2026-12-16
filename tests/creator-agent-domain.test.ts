import { connectMcpInMemory } from '@keeco/protocol-mcp/sdk';
import { describe, expect, it, vi } from 'vitest';
import { newEntityId } from '@keeco/ids';
import { createMemorySessionCore, InMemorySessionStore } from '@keeco/session';
import { generateMasterKey, SecretsBox } from '@keeco/secrets';
import {
  InMemoryModelCatalogStore,
  ModelCatalogService,
  PersonalLocalModelAccessPolicy,
  ProviderCredentialResolver,
  ProviderProbe,
  type ModelPublicationRevision
} from '@keeco/model-gateway';
import {
  AgentAuthoringService,
  AgentLifecycleService,
  AgentAdmissionService,
  NativeAgentBuildService,
  InMemoryAgentPlatformStore,
  CandidateConfigurationService,
  CandidatePluginResolutionService,
  isGraphAgentSpec
} from '@keeco/agent-platform';
import { compileGraphSource } from '@keeco/agent-runtime/graph';
import {
  InMemorySkillStore,
  SkillService,
  SkillPublicationService,
  type SkillPublicationRevision
} from '@keeco/skills';
import {
  CreatorService,
  CreatorRegistry,
  MemoryCreatorStore,
  creatorDigest,
  type CreatorCreationContext,
  type CreatorDomain,
  type CreatorActor
} from '@keeco/creator-runtime';
import { agentCreatorContribution } from '@keeco/agent-creator';
import { skillCreatorContribution } from '@keeco/skill-creator';
import { createCreatorAgentDomain } from '../packages/plugins/src/modules/authoring/agent-creator/src/domain.js';
import { createCreatorSkillDomain } from '../packages/plugins/src/modules/authoring/skill-creator/src/domain.js';
import { assertExecutableGraphPlan } from '../packages/execution-plane/dist/harness/workflow-runtime.js';
import { createCreatorMcpServer } from '@keeco/plugins/authoring';
import { createCreatorAgentOriginReader } from '@keeco/execution-plane';
import { createPersonalCreatorServices } from '../packages/execution-plane/src/creator-platform.js';

function setup() {
  const actor: CreatorActor = {
    tenantId: newEntityId(),
    userId: newEntityId(),
    sessionId: newEntityId()
  };
  const store = new InMemoryAgentPlatformStore();
  const agents = new AgentAuthoringService(store);
  const lifecycle = new AgentLifecycleService(store);
  const skills = new SkillService(new InMemorySkillStore());
  const rows = new Map<string, SkillPublicationRevision>();
  const publications = new SkillPublicationService(skills, {
    async save(row) {
      rows.set(row.revisionDigest, structuredClone(row));
    },
    async read(tenantId, digest) {
      const row = rows.get(digest);
      return row?.tenantId === tenantId ? row : null;
    }
  });
  const model = {
    id: 'fixture',
    catalogId: newEntityId(),
    revisionDigest: creatorDigest('fixture-model')
  };
  const providerId = newEntityId();
  const providerRouteId = newEntityId();
  let authorized = true;
  const authorize = async (who: CreatorActor) => {
    if (!authorized || creatorDigest(who) !== creatorDigest(actor))
      throw new Error('not authorized');
  };
  // This file tests real domain persistence and admission. The execution port
  // is explicitly a fixture, not an assertion of real model testing.
  const test: CreatorDomain['test'] = async ({ candidate, examples }) => ({
    id: newEntityId(),
    executionId: newEntityId(),
    candidateDigest: candidate.digest,
    examplesDigest: creatorDigest(examples),
    passed: true,
    results: examples.map((entry) => ({
      input: entry.input,
      output: '100%',
      passed: true,
      detail: 'fixture execution'
    }))
  });
  const skillDomain = createCreatorSkillDomain({
    skills,
    publications,
    authorize,
    test,
    async model() {
      return { identifier: model.id, revisionDigest: model.revisionDigest };
    }
  });
  const configuration = new CandidateConfigurationService(store, {
    models: {
      async resolveModelRevision(_who, dep) {
        return {
          dependencyId: dep.id,
          modelId: model.id,
          catalogId: model.catalogId,
          revisionDigest: model.revisionDigest,
          providerId,
          providerRouteId,
          providerKey: 'fixture',
          baseUrl: 'https://fixture.invalid',
          upstreamModelId: 'fixture',
          ingressProtocol: 'openai',
          upstreamProtocol: 'openai',
          routeStrategy: 'native',
          rpmLimit: 100,
          tpmLimit: 10000,
          contextWindowTokens: 10000,
          modelOutputTokens: 1000,
          complianceTags: [],
          routeRevisionDigest: creatorDigest('route'),
          policyDigest: creatorDigest('policy')
        };
      }
    },
    dependencies: {
      async resolveDependencyRevision(who, dep) {
        const skill = await publications.resolve(who.tenantId, dep.revisionDigest);
        return {
          id: dep.id,
          kind: 'skill',
          revisionId: skill.revisionId,
          revisionDigest: skill.revisionDigest
        };
      }
    }
  });
  const admitAuthor = async (
    who: { tenantId: string; userId: string },
    agent: { createdBy: string }
  ) =>
    authorized &&
    who.tenantId === actor.tenantId &&
    who.userId === actor.userId &&
    agent.createdBy === actor.userId;
  const admission = new AgentAdmissionService(
    store,
    configuration,
    admitAuthor,
    undefined,
    assertExecutableGraphPlan
  );
  const creatorStore = new MemoryCreatorStore();
  const domain = createCreatorAgentDomain({
    creationOrigin: createCreatorAgentOriginReader(creatorStore, authorize),
    agents,
    lifecycle,
    admission,
    build: new NativeAgentBuildService(store, admitAuthor),
    plugins: new CandidatePluginResolutionService(store),
    authorize,
    test,
    resources: {
      async resolve(_who, content) {
        return {
          ...(content.modelId ? { model } : {}),
          plugins: [],
          skills: await Promise.all(
            content.existingSkillIds.map(async (id) => {
              const skill = await skills.getSkill(actor.tenantId, { id });
              const pin = await publications.capture(actor.tenantId, skill.latestRevisionId!);
              return { id, revisionId: pin.revisionId, revisionDigest: pin.revisionDigest };
            })
          )
        };
      },
      async validate(who) {
        await authorize(who);
      }
    },
    async verifySkillPublication(who, artifact) {
      const pin = await publications.resolve(who.tenantId, artifact.publication!.digest);
      const document = await skills.readInstruction(who.tenantId, pin.revisionId);
      if (
        pin.skillId !== artifact.draft.entityId ||
        document.text !== artifact.candidate?.snapshot['instruction']
      )
        throw new Error('publication changed');
    }
  });
  const registry = new CreatorRegistry();
  registry.register(skillCreatorContribution());
  registry.register(agentCreatorContribution());
  const service = new CreatorService({
    registry,
    store: creatorStore,
    authorize,
    domains: { agent: domain, skill: skillDomain }
  });
  const input = {
    name: '销售分析员',
    description: '分析销售增长率',
    instruction: '使用技能计算增长率。',
    modelId: model.catalogId,
    newSkills: [
      {
        key: 'growth',
        name: '增长率',
        description: '计算增长率',
        instruction: '增长率 = (本期 - 上期) / 上期。',
        examples: [{ input: '本期 10，上期 5', expectation: '100%' }]
      }
    ],
    examples: [{ input: '本期 10，上期 5', expectation: '100%' }]
  };
  return {
    actor,
    store,
    agents,
    lifecycle,
    skills,
    publications,
    domain,
    registry,
    creatorStore,
    service,
    input,
    revoke: () => {
      authorized = false;
    }
  };
}

async function prepare(f: ReturnType<typeof setup>) {
  const job = await f.service.create(f.actor, 'agent-creator', f.input, 'request');
  const tested = await f.service.test(f.actor, job.id, job.version);
  return f.service.prepare(f.actor, job.id, tested.version);
}

async function sessionModelHost() {
  const f = setup();
  const { actor } = f;
  const sessions = new InMemorySessionStore(createMemorySessionCore());
  await sessions.createSession({
    tenantId: actor.tenantId,
    sessionId: actor.sessionId,
    workspaceId: newEntityId(),
    ownerType: 'human',
    ownerId: actor.userId,
    title: 'Agent model selection',
    now: new Date()
  });
  const runId = newEntityId();
  await sessions.setMainRun(actor, actor.sessionId, runId);
  const catalog = new InMemoryModelCatalogStore();
  const policy = new PersonalLocalModelAccessPolicy(catalog);
  const credentials = new ProviderCredentialResolver(
    new SecretsBox({ masterKey: generateMasterKey() })
  );
  const modelService = new ModelCatalogService(
    catalog,
    credentials,
    new ProviderProbe({ store: catalog, credentials }),
    policy
  );
  const owner = { ...actor, admin: false, managementScope: 'own' as const };
  const provider = await modelService.createProvider(owner, {
    providerKey: 'test-provider',
    name: 'Test provider',
    baseUrl: 'https://provider.example.test/v1',
    apiKey: 'test-only'
  });
  const addModel = (name: string) =>
    modelService.createModel(owner, {
      providerId: provider.id,
      name,
      modelId: name,
      upstreamModelId: name,
      protocol: 'openai.chat'
    });
  const accountDefault = await addModel('configured-default');
  await modelService.savePreference(owner, {
    modelScope: 'personal',
    defaultModelId: accountDefault.id
  });
  const main = await addModel('session-main');
  const current = await addModel('current-run');
  const revisions = new Map<string, ModelPublicationRevision>();
  const invoked: string[] = [];
  const { service } = createPersonalCreatorServices({
    registry: f.registry,
    models: catalog,
    modelPolicy: policy,
    skills: f.skills,
    modelCall: async ({ generate, expectedModelFingerprint, modelIdentifier }) => {
      invoked.push(modelIdentifier);
      return {
        content: generate.responseFormat ? '{"passed":true,"detail":"Matched"}' : '100%',
        modelFingerprint: expectedModelFingerprint!
      };
    },
    storage: {
      sessions,
      selectedModel: async (tenant, run) =>
        tenant === actor.tenantId && run === runId
          ? { modelCatalogId: main.id, identifier: main.modelId }
          : undefined,
      jobs: f.creatorStore,
      agents: f.store,
      models: {
        save: async (_tenant, model) => {
          revisions.set(model.revisionDigest, model);
        },
        read: async (_tenant, digest) => revisions.get(digest) ?? null
      },
      skills: { save: vi.fn(), read: vi.fn() },
      tests: {
        run: (who, operationKey, requestDigest, execute) =>
          execute({ id: newEntityId(), actor: who, operationKey, requestDigest })
      },
      canAuthor: async () => true,
      hasQuestions: async () => false,
      pendingApproval: async () => false
    }
  });
  const input = {
    name: f.input.name,
    description: f.input.description,
    instruction: '计算增长率。',
    examples: f.input.examples
  };
  const modelOrigin: NonNullable<CreatorActor['modelOrigin']> = {
    runId: newEntityId(),
    sessionId: actor.sessionId,
    callId: newEntityId(),
    attemptId: newEntityId(),
    generation: 1,
    bindingDigest: creatorDigest('run'),
    principal: {
      tenantId: actor.tenantId,
      workspaceId: newEntityId(),
      subjectId: actor.userId,
      subjectKind: 'user',
      source: 'trusted-local'
    },
    modelCatalogId: current.id,
    modelIdentifier: current.modelId,
    modelSemanticDigest: null,
    agentReleaseId: null,
    tool: null
  };
  const pinnedModel = async (job: Awaited<ReturnType<typeof service.create>>) => {
    const draft = await f.agents.getDraft(actor.tenantId, job.artifacts[0]!.draft.entityId);
    const model = draft.spec.dependencyRequirements.find(
      (dependency) => dependency.kind === 'model'
    );
    return model && revisions.get(model.revisionDigest)?.catalogId;
  };
  return {
    actor,
    modelOrigin,
    accountDefault,
    current,
    main,
    service,
    input,
    pinnedModel,
    invoked
  };
}

it('pins explicit, current tool run and main run model selections in order', async () => {
  const f = await sessionModelHost();
  const toolActor = { ...f.actor, modelOrigin: f.modelOrigin };
  // Display-name uniqueness: each creation in one tenant needs its own name.
  const create = (actor: CreatorActor, key: string, modelId?: string) =>
    f.service.create(
      actor,
      'agent-creator',
      { ...f.input, name: `${f.input.name} ${key}`, modelId },
      key
    );
  expect(await f.pinnedModel(await create(f.actor, 'main-run'))).toBe(f.main.id);
  expect(await f.pinnedModel(await create(toolActor, 'current-run'))).toBe(f.current.id);
  expect(await f.pinnedModel(await create(toolActor, 'override', f.accountDefault.id))).toBe(
    f.accountDefault.id
  );
  await expect(create(toolActor, 'invalid-override', newEntityId())).rejects.toMatchObject({
    code: 'modelhub_not_found'
  });
});

it.each(['connected', 'removed'] as const)(
  'keeps a %s model unbound and tests the same saved Agent after a publishable model is selected',
  async (kind) => {
    const f = await sessionModelHost();
    const unavailable = {
      ...f.actor,
      modelOrigin: {
        ...f.modelOrigin,
        modelCatalogId: kind === 'connected' ? null : newEntityId(),
        modelIdentifier: kind === 'connected' ? 'connected/device/model' : 'removed'
      }
    };
    const job = await f.service.create(
      unavailable,
      'agent-creator',
      f.input,
      'without-catalog-binding'
    );
    expect(await f.pinnedModel(job)).toBeUndefined();
    await expect(f.service.test(unavailable, job.id, job.version)).rejects.toMatchObject({
      code: 'creator_model_required'
    });
    const failed = await f.service.get(f.actor, job.id);
    const toolActor = { ...f.actor, modelOrigin: f.modelOrigin };
    const revised = await f.service.revise(toolActor, failed.id, failed.version, f.input);
    expect(revised.artifacts[0]!.draft.entityId).toBe(job.artifacts[0]!.draft.entityId);
    expect(await f.pinnedModel(revised)).toBe(f.current.id);
    const tested = await f.service.test(toolActor, revised.id, revised.version);
    expect(tested.artifacts[0]!.evidence?.passed).toBe(true);
    expect(f.invoked).toEqual([f.current.id, f.current.id]);
  }
);

it('links the actual Agent creation transaction to the immutable Creator origin', async () => {
  const f = setup();
  const creation: CreatorCreationContext = {
    subject: {
      scope: { tenantId: f.actor.tenantId, userId: f.actor.userId },
      creator: { kind: 'local-owner', id: newEntityId() },
      deviceId: newEntityId()
    },
    source: { kind: 'host' },
    assertCurrent: async () => {}
  };
  const job = await f.service.create(
    f.actor,
    'agent-creator',
    { ...f.input, newSkills: [] },
    'proven-creator',
    undefined,
    undefined,
    creation
  );
  expect(job.state).toBe('draft');
  const artifact = job.artifacts.find((entry) => entry.draft.kind === 'agent')!;
  expect(
    await f.store.getCreationEvidence(f.actor.tenantId, artifact.draft.entityId)
  ).toMatchObject({
    schemaVersion: 3,
    origin: 'creator-job',
    creator: creation.subject.creator,
    deviceId: creation.subject.deviceId,
    source: {
      jobId: job.id,
      creationId: job.creation!.id,
      creationDigest: job.creation!.contentDigest
    }
  });
});

it('recovers a committed Agent receipt after cancellation without rewriting its Creator origin', async () => {
  const f = setup();
  const creation: CreatorCreationContext = {
    subject: {
      scope: { tenantId: f.actor.tenantId, userId: f.actor.userId },
      creator: { kind: 'account', id: newEntityId() },
      deviceId: newEntityId()
    },
    source: { kind: 'host' },
    assertCurrent: async () => {}
  };
  const create = f.agents.createAgent.bind(f.agents);
  vi.spyOn(f.agents, 'createAgent').mockImplementationOnce(async (...args) => {
    await create(...args);
    await f.creatorStore.requestCancellation(f.actor, args[3]!.source.jobId, {
      actorUserId: f.actor.userId,
      requestedAt: new Date().toISOString(),
      source: { kind: 'button', id: newEntityId() }
    });
    throw new Error('worker lost receipt after commit');
  });
  const pending = await f.service.create(
    f.actor,
    'agent-creator',
    { ...f.input, newSkills: [] },
    'recover-origin',
    undefined,
    undefined,
    creation
  );
  expect(pending.state).toBe('cancelling');
  const [agent] = await f.agents.listAgents(f.actor.tenantId);
  const root = await f.store.getCreationEvidence(f.actor.tenantId, agent!.id);
  const recovered = await f.service.get(f.actor, pending.id);
  expect(recovered.state).toBe('cancelled');
  expect(recovered.artifacts.find((entry) => entry.draft.kind === 'agent')?.draft.entityId).toBe(
    agent!.id
  );
  expect(recovered.creation).toEqual(pending.creation);
  expect(await f.store.getCreationEvidence(f.actor.tenantId, agent!.id)).toEqual(root);
  expect(await f.agents.listAgents(f.actor.tenantId)).toHaveLength(1);
});

function decision(job: Awaited<ReturnType<typeof prepare>>) {
  return {
    jobId: job.id,
    confirmationId: job.confirmation!.id,
    digest: job.confirmation!.digest,
    decision: 'publish' as const,
    source: { kind: 'button' as const, id: newEntityId() }
  };
}

describe('Agent Creator domain integration', () => {
  it('updates one Skill with an explicit revision and draft precondition', async () => {
    const f = setup();
    const publish = async (input: Record<string, unknown>, key: string) => {
      const job = await f.service.create(f.actor, 'skill-creator', input, key);
      const tested = await f.service.test(f.actor, job.id, job.version);
      return f.service.decide(
        f.actor,
        decision(await f.service.prepare(f.actor, job.id, tested.version))
      );
    };
    const first = await publish(f.input.newSkills[0]!, 'skill-first');
    const a = first.artifacts[0]!;
    const old = await f.skills.getDraft(f.actor.tenantId, a.draft.entityId, f.actor.userId);
    const target = {
      skillId: a.draft.entityId,
      revisionId: a.publication!.revisionId,
      draftContentDigest: old?.contentDigest ?? null
    };
    const second = await publish(
      {
        ...f.input.newSkills[0],
        target,
        instruction: '先给结论，再解释增长率计算；上期为零时说明限制。'
      },
      'skill-second'
    );
    expect(second.artifacts[0]!.draft.entityId).toBe(a.draft.entityId);
    expect(second.artifacts[0]!.publication!.revisionId).not.toBe(a.publication!.revisionId);
    expect(await f.skills.listSkills(f.actor.tenantId)).toHaveLength(1);
    await expect(
      f.service.create(f.actor, 'skill-creator', { ...f.input.newSkills[0], target }, 'stale-skill')
    ).rejects.toThrow();
  });
  it('publishes source/HTML and Skill changes as a confirmed new revision of the same Agent', async () => {
    const f = setup();
    const publish = async (input: Record<string, unknown>, key: string) => {
      const job = await f.service.create(f.actor, 'agent-creator', input, key);
      const tested = await f.service.test(f.actor, job.id, job.version);
      return f.service.decide(
        f.actor,
        decision(await f.service.prepare(f.actor, job.id, tested.version))
      );
    };
    const first = await publish({ ...f.input, newSkills: [] }, 'first');
    const id = first.artifacts[0]!.draft.entityId;
    const draft = await f.agents.getDraft(f.actor.tenantId, id);
    const research = {
      sources: [{ url: 'https://example.org/research/', scope: 'prefix' }],
      htmlReports: true
    };
    const next = await publish(
      { ...f.input, target: { agentId: id, expectedDraftVersion: draft.version }, research },
      'second'
    );
    expect(next.artifacts.find((a) => a.draft.kind === 'agent')!.draft.entityId).toBe(id);
    expect(await f.agents.listAgents(f.actor.tenantId)).toHaveLength(1);
    const installed = await f.lifecycle.resolveInstalledConfig({
      tenantId: f.actor.tenantId,
      agentId: id,
      allowGraph: true
    });
    expect(installed.canonicalSpec).toMatchObject({ research });
    expect(
      installed.canonicalSpec.dependencyRequirements.filter((d) => d.kind === 'skill')
    ).toHaveLength(1);
    expect(installed.revision.id).not.toBe(first.artifacts[0]!.publication!.revisionId);
    await expect(
      f.service.create(
        f.actor,
        'agent-creator',
        { ...f.input, target: { agentId: id, expectedDraftVersion: draft.version } },
        'stale'
      )
    ).rejects.toThrow();
  });
  it('exposes Agent creation through actual MCP while composing Skill creation in the same Session', async () => {
    const f = setup();
    const registry = new CreatorRegistry();
    registry.register(skillCreatorContribution());
    registry.register(agentCreatorContribution());
    const server = createCreatorMcpServer(
      {
        registry,
        service: () => f.service,
        catalog: async () => ({ models: [{ id: f.input.modelId }] })
      },
      'agent-creator',
      f.actor
    );
    const client = await connectMcpInMemory(server, {
      name: 'agent-creator-contract',
      version: '0.1.0'
    });
    try {
      const tools = await client.listTools();
      expect(tools.tools.map((tool) => tool.name)).toContain('agent_creator_create');
      expect(tools.tools.find((tool) => tool.name === 'agent_creator_create')?.title).toBe(
        '创建智能体 · 保存草稿'
      );
      expect(tools.tools.some((tool) => /confirm|commit|resume/.test(tool.name))).toBe(false);
      const result = await client.callTool({
        name: 'agent_creator_create',
        arguments: { requestKey: 'mcp-agent', input: f.input }
      });
      expect(result.isError).not.toBe(true);
      const jobs = await f.service.list(f.actor);
      expect(jobs).toHaveLength(1);
      expect(jobs[0]!.sessionId).toBe(f.actor.sessionId);
      expect(jobs[0]!.artifacts.map((artifact) => artifact.draft.kind)).toEqual(['skill', 'agent']);
      expect(jobs[0]!.artifacts.every((artifact) => !artifact.publication)).toBe(true);
    } finally {
      await client.close();
      await server.close();
    }
  });
  it('reuses an authorized published Skill revision without creating another Skill', async () => {
    const f = setup();
    const seed = await f.service.create(
      f.actor,
      'skill-creator',
      f.input.newSkills[0]!,
      'existing-skill'
    );
    const testedSkill = await f.service.test(f.actor, seed.id, seed.version);
    const publishedSkill = await f.service.decide(
      f.actor,
      decision(await f.service.prepare(f.actor, seed.id, testedSkill.version))
    );
    const skill = publishedSkill.artifacts[0]!;
    const job = await f.service.create(
      f.actor,
      'agent-creator',
      { ...f.input, newSkills: [], existingSkillIds: [skill.draft.entityId] },
      'reuse-agent'
    );
    expect(job.artifacts).toHaveLength(1);
    const tested = await f.service.test(f.actor, job.id, job.version);
    const published = await f.service.decide(
      f.actor,
      decision(await f.service.prepare(f.actor, job.id, tested.version))
    );
    expect(published.state).toBe('published');
    expect((await f.skills.listSkills(f.actor.tenantId)).map((entry) => entry.id)).toEqual([
      skill.draft.entityId
    ]);
    const draft = await f.agents.getDraft(f.actor.tenantId, published.artifacts[0]!.draft.entityId);
    expect(draft.spec.dependencyRequirements).toContainEqual({
      id: `skill-${skill.draft.entityId}`,
      kind: 'skill',
      revisionDigest: skill.publication!.digest
    });
  });
  it('saves an incomplete native draft without inventing a model and completes the same Agent after selection', async () => {
    const f = setup();
    const { modelId, ...input } = f.input;
    const job = await f.service.create(f.actor, 'agent-creator', input, 'no-model');
    expect(job.state).toBe('draft');
    const agent = job.artifacts.find((entry) => entry.draft.kind === 'agent')!;
    const stored = await f.agents.getDraft(f.actor.tenantId, agent.draft.entityId);
    expect(stored.spec.dependencyRequirements.some((entry) => entry.kind === 'model')).toBe(false);
    await expect(f.service.test(f.actor, job.id, job.version)).rejects.toThrow('选择可用模型');
    const blocked = await f.service.get(f.actor, job.id);
    expect(blocked.failure).toContain('选择可用模型');
    expect(blocked.artifacts.find((entry) => entry.key === 'agent')!.candidate).toBeUndefined();
    expect(blocked.artifacts.every((entry) => !entry.publication)).toBe(true);
    const revised = await f.service.revise(f.actor, job.id, blocked.version, { ...input, modelId });
    expect(revised.artifacts.find((entry) => entry.key === 'agent')!.draft.entityId).toBe(
      agent.draft.entityId
    );
    const tested = await f.service.test(f.actor, job.id, revised.version);
    expect(tested.artifacts.every((entry) => entry.evidence?.passed)).toBe(true);
  });
  it.each([false, true])(
    'revises the retained Agent after Skill-only publication, including legacy receipt=%s',
    async (legacy) => {
      const f = setup();
      const job = await prepare(f);
      const selected = await f.service.prepare(f.actor, job.id, job.version, [
        job.artifacts[0]!.key
      ]);
      const partial = await f.service.decide(f.actor, decision(selected));
      if (legacy)
        await f.creatorStore.locked(f.actor, partial.id, async (stored, save) => {
          delete stored.artifacts[0]!.inputDigest;
          await save();
        });
      const current = await f.service.get(f.actor, partial.id);
      const published = current.artifacts[0]!;
      const skillWrite = vi.spyOn(f.skills, 'putSessionDraft');
      const revised = await f.service.revise(f.actor, partial.id, current.version, {
        ...f.input,
        instruction: '使用技能计算增长率，使用中文说明计算公式。'
      });
      expect(revised.state).toBe('draft');
      expect(revised.confirmation).toBeUndefined();
      expect(revised.artifacts[0]!.publication).toEqual(published.publication);
      expect(revised.artifacts[0]!.candidate).toEqual(published.candidate);
      expect(revised.artifacts[0]!.evidence).toEqual(published.evidence);
      expect(revised.artifacts[1]!.draft.entityId).toBe(current.artifacts[1]!.draft.entityId);
      expect(revised.artifacts[1]!.evidence).toBeUndefined();
      expect(skillWrite).not.toHaveBeenCalled();
      await expect(f.service.decide(f.actor, decision(selected))).rejects.toThrow(
        'creator_confirmation_changed'
      );
      const tested = await f.service.test(f.actor, revised.id, revised.version);
      const ready = await f.service.prepare(f.actor, revised.id, tested.version);
      const done = await f.service.decide(f.actor, decision(ready));
      expect(done.state).toBe('published');
      const installed = await f.lifecycle.resolveInstalledConfig({
        tenantId: f.actor.tenantId,
        agentId: done.artifacts[1]!.draft.entityId,
        allowGraph: true
      });
      expect(
        installed.canonicalSpec.dependencyRequirements.find((entry) => entry.kind === 'skill')
          ?.revisionDigest
      ).toBe(published.publication!.digest);
      expect(await f.skills.listRevisions(f.actor.tenantId, published.draft.entityId)).toHaveLength(
        1
      );
    }
  );

  it('refuses an overwrite of a published Skill and allows a new draft while retaining its original receipt', async () => {
    const f = setup();
    const job = await prepare(f);
    const selection = await f.service.prepare(f.actor, job.id, job.version, [
      job.artifacts[0]!.key
    ]);
    const partial = await f.service.decide(f.actor, decision(selection));
    const changed = { ...f.input.newSkills[0]!, instruction: '上期为零时说明无法计算增长率。' };
    const write = vi.spyOn(f.skills, 'putSessionDraft');
    await expect(
      f.service.revise(f.actor, partial.id, partial.version, { ...f.input, newSkills: [changed] })
    ).rejects.toThrow('已发布内容已保留');
    expect(write).not.toHaveBeenCalled();
    const failed = await f.service.get(f.actor, partial.id);
    const revised = await f.service.revise(f.actor, failed.id, failed.version, {
      ...f.input,
      newSkills: [{ ...changed, key: 'growth-improved' }]
    });
    expect(revised.artifacts).toHaveLength(3);
    expect(revised.artifacts[0]!.publication).toEqual(partial.artifacts[0]!.publication);
    expect(revised.artifacts[1]!.draft.entityId).not.toBe(partial.artifacts[0]!.draft.entityId);
    expect(revised.artifacts[2]!.dependencies).toEqual(['skill.growth-improved']);
    const tested = await f.service.test(f.actor, revised.id, revised.version);
    const ready = await f.service.prepare(f.actor, tested.id, tested.version);
    expect(ready.confirmation!.artifactKeys).toEqual(['skill.growth-improved', 'agent']);
    const done = await f.service.decide(f.actor, decision(ready));
    expect(done.state).toBe('published');
    expect(done.artifacts[0]!.publication).toEqual(partial.artifacts[0]!.publication);
  });
  it.each(['skill', 'agent'] as const)(
    'recovers a completed %s draft after a lost response without replaying or creating later resources',
    async (kind) => {
      const f = setup();
      const skillSave = f.skills.putSessionDraft.bind(f.skills);
      const agentCreate = f.agents.createAgent.bind(f.agents);
      const skillCalls = vi.spyOn(f.skills, 'putSessionDraft');
      const agentCalls = vi.spyOn(f.agents, 'createAgent');
      if (kind === 'skill')
        skillCalls.mockImplementationOnce(async (input) => {
          await skillSave(input);
          throw new Error('lost draft response');
        });
      else
        agentCalls.mockImplementationOnce(async (input) => {
          await agentCreate(input);
          throw new Error('lost draft response');
        });
      await expect(
        f.service.create(f.actor, 'agent-creator', f.input, 'lost-draft')
      ).rejects.toThrow('lost draft response');
      const [failed] = await f.service.list(f.actor);
      expect(failed!.activeStep?.draft?.kind).toBe(kind);
      const frozenContext = failed!.activeStep?.draft?.prepared;
      vi.spyOn(f.domain, 'prepareDraft').mockRejectedValue(
        new Error('must not resolve resources again')
      );
      await f.service.cancel(f.actor, failed!.id);
      const settled = await f.service.get(f.actor, failed!.id);
      expect(settled.state).toBe('cancelled');
      expect(settled.failure).toBeUndefined();
      expect(settled.activeStep).toBeUndefined();
      expect(settled.artifacts).toHaveLength(kind === 'skill' ? 1 : 2);
      expect(settled.artifacts.every((entry) => !entry.candidate && !entry.publication)).toBe(true);
      expect(skillCalls).toHaveBeenCalledTimes(1);
      expect(agentCalls).toHaveBeenCalledTimes(kind === 'skill' ? 0 : 1);
      if (kind === 'agent') {
        expect(settled.artifacts.at(-1)!.draft.authoring).toEqual(frozenContext);
        expect(
          await f.store.listReleases(f.actor.tenantId, settled.artifacts.at(-1)!.draft.entityId)
        ).toHaveLength(0);
      }
      expect((await f.service.list(f.actor))[0]).toEqual(settled);
    }
  );

  it('retains an incomplete Skill write as uncertain instead of silently finishing it after cancellation', async () => {
    const f = setup();
    const write = vi
      .spyOn(f.skills, 'putSessionDraft')
      .mockRejectedValueOnce(new Error('draft not written'));
    await expect(
      f.service.create(f.actor, 'agent-creator', f.input, 'incomplete-draft')
    ).rejects.toThrow('draft not written');
    const [failed] = await f.service.list(f.actor);
    await f.service.cancel(f.actor, failed!.id);
    const pending = await f.service.get(f.actor, failed!.id);
    expect(pending.state).toBe('cancelling');
    expect(pending.activeStep?.kind).toBe('draft');
    expect(pending.artifacts).toHaveLength(0);
    expect(write).toHaveBeenCalledTimes(1);
  });

  it('recovers a committed Skill after a lost index response and cancellation without re-publishing', async () => {
    const f = setup();
    const job = await prepare(f);
    const publish = vi.spyOn(f.skills, 'publishRevision');
    vi.spyOn(f.publications, 'capture').mockImplementationOnce(async () => {
      throw new Error('lost publication index response');
    });
    const uncertain = await f.service.decide(f.actor, decision(job));
    expect(uncertain.state).toBe('partial');
    expect(publish).toHaveBeenCalledTimes(1);
    expect((await f.service.cancel(f.actor, job.id)).state).toBe('cancelling');
    const settled = await f.service.get(f.actor, job.id);
    expect(settled.state).toBe('cancelled');
    expect(settled.activeStep).toBeUndefined();
    expect(settled.artifacts[0]!.publication?.activated).toBe(true);
    expect(settled.artifacts[1]!.publication).toBeUndefined();
    expect(publish).toHaveBeenCalledTimes(1);
    expect(
      await f.skills.listRevisions(f.actor.tenantId, settled.artifacts[0]!.draft.entityId)
    ).toHaveLength(1);
    expect(
      await f.store.listReleases(f.actor.tenantId, settled.artifacts[1]!.draft.entityId)
    ).toHaveLength(0);
    expect((await f.service.list(f.actor))[0]).toEqual(settled);
  });

  it.each([true, false])(
    'recovers the exact Agent revision after cancellation, with activation=%s, without activating it',
    async (activated) => {
      const f = setup();
      const job = await prepare(f);
      const activate = f.lifecycle.activateForPersonalUse.bind(f.lifecycle);
      const calls = vi
        .spyOn(f.lifecycle, 'activateForPersonalUse')
        .mockImplementationOnce(async (input) => {
          if (activated) await activate(input);
          throw new Error('activation response unavailable');
        });
      const uncertain = await f.service.decide(f.actor, decision(job));
      expect(uncertain.state).toBe('partial');
      await f.service.cancel(f.actor, job.id);
      const settled = await f.service.get(f.actor, job.id);
      expect(settled.failure).toBeUndefined();
      expect(settled.state).toBe('cancelled');
      const receipt = settled.artifacts.at(-1)!.publication!;
      expect(receipt.activated).toBe(activated);
      expect(calls).toHaveBeenCalledTimes(1);
      const revisions = await f.agents.listRevisions(f.actor.tenantId, receipt.entityId);
      expect(revisions).toHaveLength(1);
      expect(receipt.revisionId).toBe(revisions[0]!.id);
      expect(await f.store.listReleases(f.actor.tenantId, receipt.entityId)).toHaveLength(
        activated ? 1 : 0
      );
      if (activated)
        expect(
          (
            await f.lifecycle.resolveInstalledConfig({
              tenantId: f.actor.tenantId,
              agentId: receipt.entityId,
              allowGraph: true
            })
          ).revision.id
        ).toBe(receipt.revisionId);
    }
  );
  it('publishes a Skill separately and later binds that exact revision in the retained Agent', async () => {
    const f = setup();
    const job = await prepare(f);
    const selected = await f.service.prepare(f.actor, job.id, job.version, [job.artifacts[0]!.key]);
    const skills = await f.service.decide(f.actor, decision(selected));
    expect(skills.state).toBe('tested');
    const agent = skills.artifacts.at(-1)!;
    expect(await f.store.listReleases(f.actor.tenantId, agent.draft.entityId)).toHaveLength(0);
    const skillPublication = skills.artifacts[0]!.publication!;
    expect(
      (await f.skills.getSkill(f.actor.tenantId, { id: skillPublication.entityId }))
        .latestRevisionId
    ).toBe(skillPublication.revisionId);
    // Re-testing the retained Agent must preserve the published Skill's frozen identity.
    const retested = await f.service.test(f.actor, skills.id, skills.version);
    expect(retested.artifacts[0]!.candidate).toEqual(skills.artifacts[0]!.candidate);
    const remainder = await f.service.prepare(f.actor, job.id, retested.version);
    const done = await f.service.decide(f.actor, decision(remainder));
    expect(done.failure).toBeUndefined();
    expect(done.state).toBe('published');
    const installed = await f.lifecycle.resolveInstalledConfig({
      tenantId: f.actor.tenantId,
      agentId: agent.draft.entityId,
      allowGraph: true
    });
    expect(
      installed.canonicalSpec.dependencyRequirements.find((entry) => entry.kind === 'skill')
        ?.revisionDigest
    ).toBe(skillPublication.digest);
    expect(await f.skills.listRevisions(f.actor.tenantId, skillPublication.entityId)).toHaveLength(
      1
    );
    expect(await f.store.listReleases(f.actor.tenantId, agent.draft.entityId)).toHaveLength(1);
  });
  it('compiles a real graph and publishes tested Skill dependencies only after combined confirmation', async () => {
    const f = setup();
    const localization = {
      name: '销售周报',
      description: '分析销售',
      i18n: {
        defaultLocale: 'zh-CN',
        translations: {
          'zh-CN': { name: '销售周报', description: '分析销售' },
          en: { name: 'Sales report', description: 'Analyze sales' }
        }
      }
    };
    Object.assign(f.input, localization);
    Object.assign(f.input.newSkills[0]!, localization);
    const job = await prepare(f);
    const agent = job.artifacts.at(-1)!;
    const draft = await f.agents.getDraft(f.actor.tenantId, agent.draft.entityId);
    if (!isGraphAgentSpec(draft.spec)) throw new Error('Expected graph Agent spec');
    const compiled = compileGraphSource(draft.spec);
    expect(compiled.ok).toBe(true);
    expect(await f.store.listReleases(f.actor.tenantId, agent.draft.entityId)).toHaveLength(0);
    expect(
      (await f.skills.getSkill(f.actor.tenantId, { id: job.artifacts[0]!.draft.entityId }))
        .latestRevisionId
    ).toBeNull();
    const result = await f.service.decide(f.actor, decision(job));
    expect(result.failure).toBeUndefined();
    expect(result.state).toBe('published');
    const installed = await f.lifecycle.resolveInstalledConfig({
      tenantId: f.actor.tenantId,
      agentId: agent.draft.entityId,
      allowGraph: true
    });
    expect(installed.release.audience).toBe('personal');
    expect(installed.canonicalSpec.metadata).toMatchObject(localization);
    const skillRevision = await f.skills.getRevision(
      f.actor.tenantId,
      result.artifacts[0]!.publication!.revisionId
    );
    expect(skillRevision.manifest).toMatchObject(localization);
    expect(
      installed.canonicalSpec.dependencyRequirements.find((entry) => entry.kind === 'skill')
        ?.revisionDigest
    ).toBe(result.artifacts[0]!.publication!.digest);
    expect(result.artifacts.at(-1)!.publication!.revisionId).toBe(installed.revision.id);
    expect((await f.service.decide(f.actor, decision(job))).state).toBe('published');
    expect(await f.store.listReleases(f.actor.tenantId, agent.draft.entityId)).toHaveLength(1);
  });

  it('recovers an unobserved personal activation without duplicate skills or agent revisions', async () => {
    const f = setup();
    const job = await prepare(f);
    const activate = f.lifecycle.activateForPersonalUse.bind(f.lifecycle);
    vi.spyOn(f.lifecycle, 'activateForPersonalUse').mockImplementationOnce(async (input) => {
      await activate(input);
      throw new Error('lost activation response');
    });
    const partial = await f.service.decide(f.actor, decision(job));
    expect(partial.state).toBe('partial');
    expect(partial.artifacts[0]!.publication).toBeDefined();
    const done = await f.service.decide(f.actor, decision(job));
    expect(done.failure).toBeUndefined();
    expect(done.state).toBe('published');
    expect(
      await f.skills.listRevisions(f.actor.tenantId, done.artifacts[0]!.draft.entityId)
    ).toHaveLength(1);
    expect(
      await f.agents.listRevisions(f.actor.tenantId, done.artifacts.at(-1)!.draft.entityId)
    ).toHaveLength(1);
  });

  it('refuses changed drafts or revoked permissions before publishing any dependent skill', async () => {
    const f = setup();
    const job = await prepare(f);
    const ref = job.artifacts.at(-1)!.draft;
    const draft = await f.agents.getDraft(f.actor.tenantId, ref.entityId);
    if (!isGraphAgentSpec(draft.spec)) throw new Error('graph expected');
    draft.spec.instructions.system = 'changed outside creator';
    await f.agents.updateDraft({
      tenantId: f.actor.tenantId,
      agentId: ref.entityId,
      expectedVersion: draft.version,
      actor: f.actor.userId,
      spec: draft.spec
    });
    await expect(f.service.decide(f.actor, decision(job))).rejects.toMatchObject({
      code: 'creator_draft_changed'
    });
    expect(
      await f.skills.listRevisions(f.actor.tenantId, job.artifacts[0]!.draft.entityId)
    ).toHaveLength(0);
    f.revoke();
    await expect(f.service.get(f.actor, job.id)).rejects.toThrow('not authorized');
  });
});
