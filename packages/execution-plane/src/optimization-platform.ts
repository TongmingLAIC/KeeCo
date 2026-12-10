import { localizedAsset } from '@keeco/contracts';
import {
  authoringExecutionSchema,
  researchCapabilities,
  type AgentResearch
} from '@keeco/contracts';
import type { ResearchTools } from '@keeco/plugins/research';
import { createAuthoringResearchExecution } from './authoring-research.js';
import {
  executeAuthoringTools,
  combineAuthoringExecutions,
  authoringEvidenceMissing,
  type AuthoringExecutionPort
} from './authoring-execution.js';

import { modelOriginForActor } from './goal-model-budget.js';
import { resolveDefaultModelIdentifier } from '@keeco/model-gateway';
import type { EvaluationPort } from '@keeco/evaluation';
import type { Pool } from 'pg';
import { postgresEngine, postgresIsolatedEngine } from '@keeco/storage';
import { canUseSessionAuthoring } from './session-authoring-access.js';
import { pgSessionStore } from '@keeco/plugins/sessions';
import { newEntityId } from '@keeco/ids';
import {
  AkoService,
  SqlAkoStore,
  SkillPublicationService,
  SqlSkillPublicationStore,
  canonicalSkillManifest,
  checkSchema,
  checkOutput,
  type SkillService,
  type SkillManifest,
  type AkoSuiteInput
} from '@keeco/plugins/skills';
import {
  AgentAuthoringService,
  AgentLifecycleService,
  NativeAgentBuildService,
  AgentAdmissionService,
  CandidateConfigurationService,
  canonicalizeSpec,
  parseAgentSpec,
  isGraphAgentSpec,
  NATIVE_ARTIFACT_DEPENDENCY,
  type GraphAgentSpec,
  SqlAgentPlatformStore
} from '@keeco/plugins/agents';
import {
  compileGraphSource,
  GraphDriver,
  encodeGraphValue,
  parseGraphValue,
  graphObject
} from '@keeco/agent-runtime/graph';
import {
  isProviderHttpError,
  modelDispatchDigest,
  type ExecutionPrincipal
} from '@keeco/agent-runtime';
import {
  ModelPublicationRevisionService,
  SqlModelPublicationRevisionStore,
  resolveAuthorizedModelById,
  type ModelCatalogStore,
  type ModelAccessPolicy
} from '@keeco/model-gateway';
import {
  OptimizationError,
  OptimizationCallError,
  OptimizationService,
  SqlOptimizationStore,
  optimizationDigest as digest,
  optimizationModelView,
  type OptimizationRegistry,
  type OptimizationActor,
  type OptimizationBaseline,
  type OptimizationKind,
  type OptimizationPorts
} from '@keeco/optimization-runtime';
import { modelPublicationResolver, skillPublicationResolver } from './candidate-resolution.js';
import { assertExecutableGraphPlan, graphRuntimeRequirements } from './harness/workflow-runtime.js';
import type { createGovernedAdHocModelCall } from './model-governance.js';

type ModelPin = {
  identifier: string;
  revisionDigest: string;
  contextWindowTokens?: number | null;
  modelOutputTokens?: number | null;
};
const modelOf = (base: OptimizationBaseline) => base.snapshot['model'] as ModelPin;
const requireGraph = (raw: unknown): GraphAgentSpec => {
  const spec = parseAgentSpec(raw);
  if (
    !isGraphAgentSpec(spec) ||
    spec.pluginBindings.length ||
    spec.workflowId ||
    spec.graph.nodes.filter((n) => n.kind === 'AgentStep').length !== 1 ||
    spec.graph.nodes.some((n) => !['Start', 'AgentStep', 'Output', 'End'].includes(n.kind)) ||
    spec.graph.nodes.some(
      (n) =>
        n.kind === 'AgentStep' &&
        (n.config.agentStep.tools.length || Object.keys(n.config.agentStep.parameters ?? {}).length)
    )
  )
    throw new OptimizationError('optimization_isolated_executor_required');
  return spec;
};
const authored = (raw: unknown) => {
  const spec = requireGraph(raw);
  spec.dependencyRequirements = spec.dependencyRequirements.filter(
    (p) => !(p.kind === 'artifact' && p.id === NATIVE_ARTIFACT_DEPENDENCY)
  );
  return spec;
};
const withInstruction = (base: OptimizationBaseline, instruction: string) => {
  const spec = requireGraph(structuredClone(base.snapshot['spec']));
  const node = spec.graph.nodes.find((n) => n.kind === 'AgentStep')!;
  if (node.kind !== 'AgentStep') throw new OptimizationError('optimization_graph_invalid');
  node.config.agentStep.instructions = instruction;
  if (spec.instructions.system === base.instruction) spec.instructions.system = instruction;
  return spec;
};

export interface OptimizationHostStorage extends Pick<
  import('./creator-platform.js').CreatorHostStorage,
  'sessions' | 'agents' | 'models' | 'skills' | 'canAuthor' | 'selectedModel'
> {
  jobs: import('@keeco/optimization-runtime').OptimizationStore;
  ako: import('@keeco/plugins/skills').AkoStore;
  suites(actor: OptimizationActor): Promise<{ id: string; name: string; skillId?: string }[]>;
  recoverUsage(actor: OptimizationActor, operationId: string): Promise<number | undefined>;
}

export function createPersonalOptimizationServices(options: {
  pool?: Pool;
  storage?: OptimizationHostStorage;
  registry: OptimizationRegistry;
  models: ModelCatalogStore;
  modelPolicy: ModelAccessPolicy;
  modelCall: ReturnType<typeof createGovernedAdHocModelCall>;
  skills: SkillService;
  ako?: AkoService;
  evaluation?: EvaluationPort;
  execution?: AuthoringExecutionPort;
  sandbox?: import('./harness/workflow-runtime.js').SandboxLaneResolver;
  graphDriver?: (
    plan: import('@keeco/agent-runtime/graph').GraphPlan,
    signal: AbortSignal
  ) => import('@keeco/agent-runtime/graph').GraphDriverPort;
  research?: ResearchTools;
}) {
  const { skills, registry, pool } = options;
  if (!pool && !options.storage) throw new OptimizationError('optimization_storage_unavailable');
  const akoStore = options.storage
    ? null
    : new SqlAkoStore(postgresEngine(pool!, { detached: true }));
  const storage: OptimizationHostStorage = options.storage ?? {
    sessions: pgSessionStore(pool!),
    agents: new SqlAgentPlatformStore(postgresEngine(pool!, { detached: true }), {
      personalDataOwner: 'accountId'
    }),
    models: new SqlModelPublicationRevisionStore(postgresEngine(pool!, { detached: true })),
    skills: new SqlSkillPublicationStore(postgresEngine(pool!, { detached: true })),
    jobs: new SqlOptimizationStore(postgresIsolatedEngine(pool!)),
    ako: akoStore!,
    canAuthor: (actor) => canUseSessionAuthoring(pool!, actor),
    selectedModel: async (tenantId, runId) =>
      (
        await pool!.query<{
          binding: { model?: { modelCatalogId?: string; identifier?: string } };
        }>('SELECT binding FROM agent_runs WHERE id=$1 AND tenant_id=$2', [runId, tenantId])
      ).rows[0]?.binding?.model,
    suites: (actor) => akoStore!.listSuites(actor.tenantId, actor.userId),
    recoverUsage: async (actor, operationId) =>
      (
        await pool!.query<{ total_tokens: number }>(
          'SELECT total_tokens FROM usage_events WHERE tenant_id=$1 AND subject_user_id=$2 AND request_id=$3 AND prompt_tokens>0 AND completion_tokens>0 AND total_tokens>=prompt_tokens+completion_tokens',
          [actor.tenantId, actor.userId, operationId]
        )
      ).rows[0]?.total_tokens
  };
  const sessions = storage.sessions,
    agentStore = storage.agents,
    agents = new AgentAuthoringService(agentStore),
    lifecycle = new AgentLifecycleService(agentStore);
  const models = new ModelPublicationRevisionService(
    options.models,
    options.modelPolicy,
    storage.models
  );
  const publications = new SkillPublicationService(skills, storage.skills);
  // Borrow the existing AKO owner in API; workers need only its durable suite
  // reader. This is not another Cordis `skills` service or evaluator.
  const ako =
    options.ako ??
    new AkoService({
      store: storage.ako,
      skills,
      executor: {
        async run() {
          throw new OptimizationError('optimization_executor_unavailable');
        }
      }
    });
  const authorizeActor = async (actor: { tenantId: string; userId: string }) => {
    if (!(await storage.canAuthor(actor))) throw new OptimizationError('optimization_unauthorized');
  };
  const authorize = async (actor: OptimizationActor) => {
    await authorizeActor(actor);
    const session = await sessions.getSession(actor, actor.sessionId);
    const members = session ? await sessions.listMemberships(actor, actor.sessionId) : [];
    if (
      !session ||
      session.ownerType !== 'human' ||
      session.ownerId !== actor.userId ||
      session.lifecycle !== 'open' ||
      !members.some(
        (m) =>
          m.principalType === 'human' &&
          m.principalId === actor.userId &&
          m.status === 'active' &&
          m.role === 'owner'
      ) ||
      members.some(
        (m) =>
          m.principalType === 'human' && m.principalId !== actor.userId && m.status === 'active'
      )
    )
      throw new OptimizationError('optimization_session_unavailable');
  };
  const author = async (
    actor: { tenantId: string; userId: string },
    agent: { createdBy: string }
  ) => agent.createdBy === actor.userId && (await storage.canAuthor(actor));
  const build = new NativeAgentBuildService(agentStore, author);
  const configurations = new CandidateConfigurationService(agentStore, {
    models: modelPublicationResolver(models),
    dependencies: skillPublicationResolver(publications, async (actor, revisionDigest) => {
      if (!(await storage.canAuthor(actor))) return false;
      const publication = await publications.resolve(actor.tenantId, revisionDigest);
      const skill = await skills.getSkill(actor.tenantId, { id: publication.skillId });
      return skill.createdBy === actor.userId && skill.status === 'active';
    })
  });
  const admission = new AgentAdmissionService(
    agentStore,
    configurations,
    author,
    undefined,
    (plan) => {
      assertExecutableGraphPlan(plan);
      graphRuntimeRequirements(plan.definition.executionRequirements, options.sandbox);
    }
  );
  const selectedModel = async (actor: OptimizationActor): Promise<ModelPin> => {
    const session = await sessions.getSession(actor, actor.sessionId);
    const selected = session?.mainRunId
      ? await storage.selectedModel(actor.tenantId, session.mainRunId)
      : undefined;

    const identifier =
      selected?.modelCatalogId ??
      selected?.identifier ??
      (await resolveDefaultModelIdentifier(options.models, options.modelPolicy, actor));
    if (!identifier) throw new OptimizationError('optimization_model_required');
    const binding = await resolveAuthorizedModelById(
      options.models,
      options.modelPolicy,
      actor,
      identifier
    );
    const pin = await models.capture(actor, binding.model.id);
    return {
      identifier: pin.catalogId,
      revisionDigest: pin.revisionDigest,
      contextWindowTokens: pin.contextWindowTokens,
      modelOutputTokens: pin.modelOutputTokens
    };
  };
  const executionOf = (base: OptimizationBaseline) => {
    const value =
      base.snapshot['execution'] ??
      (base.snapshot['manifest'] as { authoringExecution?: unknown } | undefined)
        ?.authoringExecution ??
      (base.snapshot['spec'] as { authoringExecution?: unknown } | undefined)?.authoringExecution;
    return value ? authoringExecutionSchema.parse(value) : undefined;
  };
  const validateResources = async (actor: OptimizationActor, base: OptimizationBaseline) => {
    const spec = base.snapshot['spec'] as
      { executionRequirements?: { sandbox?: boolean } } | undefined;
    if (
      spec?.executionRequirements?.sandbox &&
      (!options.graphDriver || !options.sandbox?.()?.osIsolation)
    )
      throw new OptimizationError('optimization_sandbox_unavailable');
    const execution = executionOf(base);
    if (execution) {
      if (!options.execution) throw new OptimizationError('optimization_tool_executor_unavailable');
      await options.execution.validate(actor, execution);
    }
    const research = (base.snapshot['spec'] as { research?: AgentResearch } | undefined)?.research;
    if (research && researchCapabilities(research).length) {
      const available = options.research?.availability();
      if (
        !available ||
        (research.sources.length && !available.webFetch) ||
        (research.htmlReports && !available.htmlReports)
      )
        throw new OptimizationError('optimization_research_executor_required');
    }
    const model = modelOf(base);
    const pin = await models.resolve(actor, model.revisionDigest);
    if (pin.catalogId !== model.identifier)
      throw new OptimizationError('optimization_model_changed');
    for (const p of (base.snapshot['skills'] ?? []) as { revisionDigest: string; text: string }[]) {
      const pub = await publications.resolve(actor.tenantId, p.revisionDigest);
      const dependency = await skills.getSkill(actor.tenantId, { id: pub.skillId });
      if (dependency.createdBy !== actor.userId || dependency.status !== 'active')
        throw new OptimizationError('optimization_dependency_unavailable');
      if ((await skills.readInstruction(actor.tenantId, pub.revisionId)).text !== p.text)
        throw new OptimizationError('optimization_dependency_changed');
    }
  };
  const ownedSkill = async (actor: OptimizationActor, id: string) => {
    const skill = await skills.getSkill(actor.tenantId, { id });
    if (
      skill.createdBy !== actor.userId ||
      skill.status !== 'active' ||
      !skill.latestRevisionId ||
      skill.latestRevisionRevoked
    )
      throw new OptimizationError('optimization_target_unavailable');
    return skill;
  };
  const ownedAgent = async (actor: OptimizationActor, id: string) => {
    const agent = await agents.getAgent(actor.tenantId, id);
    if (agent.createdBy !== actor.userId)
      throw new OptimizationError('optimization_target_unavailable');
    return agent;
  };
  const ports: OptimizationPorts = {
    ...(options.evaluation ? { evaluation: options.evaluation } : {}),
    authorize,
    async capture(actor, kind, id) {
      await authorize(actor);
      if (kind === 'skill') {
        const skill = await ownedSkill(actor, id);
        const revision = await skills.getRevision(actor.tenantId, skill.latestRevisionId!);
        const manifest = canonicalSkillManifest(revision.manifest as SkillManifest).manifest;
        // The initial executor evaluates inline instruction Skills. Asset/script
        // closures require their own isolated executor and are not flattened.
        if (!manifest.instructionTemplate || manifest.assets?.length || manifest.pluginKeys?.length)
          throw new OptimizationError('optimization_isolated_executor_required');
        const document = await skills.readInstruction(actor.tenantId, revision.id);
        return {
          entityId: id,
          revisionId: revision.id,
          digest: document.manifestDigest,
          name: localizedAsset(skill, 'zh-CN').name,
          instruction: document.text,
          snapshot: {
            manifest,
            ...(manifest.authoringExecution && options.execution?.pin
              ? { execution: await options.execution.pin(actor, manifest.authoringExecution) }
              : {}),
            model: await selectedModel(actor)
          }
        };
      }
      const agent = await ownedAgent(actor, id);
      const installed = await lifecycle.resolveInstalledConfig({
        tenantId: actor.tenantId,
        agentId: id,
        allowGraph: true
      });
      if (installed.release.audience !== 'personal')
        throw new OptimizationError('optimization_personal_resource_required');
      const spec = authored(installed.revision.canonicalSpec);
      const draft = await agents.getDraft(actor.tenantId, id);
      if (canonicalizeSpec(authored(draft.spec)).digest !== canonicalizeSpec(spec).digest)
        throw new OptimizationError('optimization_unpublished_changes');
      const node = spec.graph.nodes.find((n) => n.kind === 'AgentStep')!;
      if (node.kind !== 'AgentStep') throw new OptimizationError('optimization_graph_invalid');
      const dep = spec.dependencyRequirements.find(
        (p) => p.id === node.config.agentStep.modelDependencyId && p.kind === 'model'
      );
      if (!dep) throw new OptimizationError('optimization_model_required');
      if (spec.dependencyRequirements.some((p) => !['model', 'skill'].includes(p.kind)))
        throw new OptimizationError('optimization_isolated_executor_required');
      const pin = await models.resolve(actor, dep.revisionDigest);
      const skillPins = await Promise.all(
        spec.dependencyRequirements
          .filter((p) => p.kind === 'skill')
          .map(async (p) => {
            const pub = await publications.resolve(actor.tenantId, p.revisionDigest);
            const dependency = await skills.getSkill(actor.tenantId, { id: pub.skillId });
            if (dependency.createdBy !== actor.userId || dependency.status !== 'active')
              throw new OptimizationError('optimization_dependency_unavailable');
            return {
              revisionDigest: p.revisionDigest,
              text: (await skills.readInstruction(actor.tenantId, pub.revisionId)).text
            };
          })
      );
      return {
        entityId: id,
        revisionId: installed.revision.id,
        digest: installed.revision.revisionDigest,
        name: localizedAsset(agent, 'zh-CN').name,
        instruction: node.config.agentStep.instructions,
        snapshot: {
          spec,
          ...(spec.authoringExecution && options.execution?.pin
            ? { execution: await options.execution.pin(actor, spec.authoringExecution) }
            : {}),
          draftVersion: draft.version,
          draftDigest: draft.digest,
          installationVersion: installed.installation.version,
          model: {
            identifier: pin.catalogId,
            revisionDigest: pin.revisionDigest,
            contextWindowTokens: pin.contextWindowTokens,
            modelOutputTokens: pin.modelOutputTokens
          },
          skills: skillPins
        }
      };
    },
    async suite(actor, kind, targetId, suiteId) {
      await authorize(actor);
      const benchmark =
        kind === 'skill'
          ? (await options.evaluation?.catalog())?.find((plan) => plan.id === suiteId)
          : undefined;
      if (benchmark && executionOf(await ports.capture(actor, kind, targetId)))
        throw new OptimizationError('optimization_tool_benchmark_executor_required');
      if (benchmark)
        return {
          id: benchmark.id,
          digest: benchmark.digest,
          repeats: benchmark.repeats,
          minGain: 0,
          development: [],
          holdout: [],
          benchmark
        };
      const suite = await ako.getSuite(actor, suiteId);
      if (
        suite.createdBy !== actor.userId ||
        (suite.skillId && (kind !== 'skill' || suite.skillId !== targetId))
      )
        throw new OptimizationError('optimization_suite_unavailable');
      const map = (partition: 'train' | 'holdout') =>
        suite.cases
          .filter((c) => c.partition === partition)
          .map(({ partition: _partition, ...c }) => c);
      return {
        id: suite.id,
        digest: suite.digest,
        repeats: suite.repeats,
        minGain: suite.minGain,
        development: map('train'),
        holdout: map('holdout')
      };
    },
    async validate(actor, base, kind) {
      await authorize(actor);
      await validateResources(actor, base);
      if (kind === 'skill') {
        const skill = await ownedSkill(actor, base.entityId);
        if (
          skill.latestRevisionId !== base.revisionId ||
          (await skills.readInstruction(actor.tenantId, base.revisionId)).manifestDigest !==
            base.digest
        )
          throw new OptimizationError('optimization_baseline_changed');
      } else {
        await ownedAgent(actor, base.entityId);
        const installed = await lifecycle.resolveInstalledConfig({
          tenantId: actor.tenantId,
          agentId: base.entityId,
          allowGraph: true
        });
        const draft = await agents.getDraft(actor.tenantId, base.entityId);
        if (
          installed.revision.id !== base.revisionId ||
          installed.revision.revisionDigest !== base.digest ||
          installed.installation.version !== base.snapshot['installationVersion'] ||
          draft.version !== base.snapshot['draftVersion'] ||
          draft.digest !== base.snapshot['draftDigest']
        )
          throw new OptimizationError('optimization_baseline_changed');
      }
    },
    tokenReservation(baseline) {
      const capacity = modelOf(baseline).contextWindowTokens;
      if (!capacity || !Number.isSafeInteger(capacity) || capacity < 1)
        throw new OptimizationError('optimization_model_capacity_required');
      return capacity;
    },
    async recoverUsage(actor, operationId) {
      return storage.recoverUsage(actor, operationId);
    },
    async generate(input) {
      await authorize(input.actor);
      await validateResources(input.actor, input.baseline);
      const pin = await models.resolve(input.actor, modelOf(input.baseline).revisionDigest);
      const response = await options
        .modelCall({
          ...(input.actor.modelOrigin ? { modelOrigin: modelOriginForActor(input.actor)! } : {}),
          tenantId: input.actor.tenantId,
          userId: input.actor.userId,
          modelIdentifier: pin.catalogId,
          ingressProtocol: pin.routing?.protocol ?? pin.ingressProtocol,
          expectedModelFingerprint: modelDispatchDigest({
            identifier: pin.catalogId,
            modelCatalogId: pin.catalogId,
            routing: { version: 1, protocol: pin.routing?.protocol ?? pin.ingressProtocol },
            routeId: pin.providerRouteId,
            providerId: pin.providerId,
            routeProtocol: pin.upstreamProtocol,
            upstreamModelId: pin.upstreamModelId,
            providerBaseUrl: pin.baseUrl
          }),
          generate: {
            instructions: input.instructions,
            transcript: input.turn?.transcript ?? [{ role: 'user', content: input.prompt }],
            tools: input.turn?.tools ?? [],
            stream: false,
            signal: input.signal,
            auditRequestId: input.auditId,
            ...(input.responseFormat &&
            ['openai.chat', 'ark.chat', 'openai.responses', 'gemini.generate_content'].includes(
              pin.upstreamProtocol
            )
              ? { responseFormat: input.responseFormat }
              : {}),
            callBudget: {
              maxInputTokens: pin.contextWindowTokens ?? 0,
              inputAccounting: 'capacity-reservation',
              maxOutputTokens: Math.min(
                8192,
                pin.modelOutputTokens || pin.contextWindowTokens || 0
              ),
              outputReservationTokens: pin.modelOutputTokens || pin.contextWindowTokens || 0
            },
            beforeDispatch: async (request) => {
              if (request.recoveryAttempt)
                throw new OptimizationError('optimization_retry_requires_new_reservation');
              await authorize(input.actor);
              await validateResources(input.actor, input.baseline);
            }
          }
        })
        .catch((error: unknown) => {
          if (
            isProviderHttpError(error) &&
            error.usage &&
            [error.usage.promptTokens, error.usage.completionTokens, error.usage.totalTokens].every(
              (value) => Number.isSafeInteger(value) && value >= 0
            ) &&
            error.usage.promptTokens > 0 &&
            error.usage.completionTokens > 0 &&
            error.usage.totalTokens >= error.usage.promptTokens + error.usage.completionTokens
          )
            throw new OptimizationCallError(error.code, error.usage.totalTokens);
          throw error;
        });
      if (
        (typeof response.content !== 'string' &&
          !(response.content === null && input.turn?.tools.length && response.toolCalls?.length)) ||
        response.usage?.totalTokens === undefined
      )
        throw new OptimizationError('optimization_usage_missing');
      return {
        content: response.content ?? '',
        totalTokens: response.usage.totalTokens,
        modelFingerprint: response.modelFingerprint,
        ...(response.toolCalls ? { toolCalls: response.toolCalls } : {})
      };
    },
    async execute(input) {
      const declared = executionOf(input.baseline);
      const research = (input.baseline.snapshot['spec'] as { research?: AgentResearch } | undefined)
        ?.research;
      const researchTools = researchCapabilities(research);
      const policy =
        declared || researchTools.length
          ? {
              ...declared,
              tools: [...new Set([...(declared?.tools ?? []), ...researchTools])],
              maxToolCalls: declared?.maxToolCalls ?? 24
            }
          : undefined;
      const call: typeof input.call = policy
        ? async (instructions, prompt) => {
            if (declared && !options.execution)
              throw new OptimizationError('optimization_tool_executor_unavailable');
            if (researchTools.length && !options.research)
              throw new OptimizationError('optimization_research_executor_required');
            const port = combineAuthoringExecutions([
              ...(declared && options.execution ? [options.execution] : []),
              ...(research && options.research && researchTools.length
                ? [
                    createAuthoringResearchExecution({
                      research: options.research,
                      policy: research,
                      operationId: newEntityId(),
                      authorize: (actor) => authorize(actor)
                    })
                  ]
                : [])
            ]);
            const result = await executeAuthoringTools({
              port,
              actor: input.actor,
              policy,
              prompt,
              signal: input.signal,
              call: (turn) =>
                input.call(
                  [...instructions, ...(research ? [`研究范围：${JSON.stringify(research)}`] : [])],
                  prompt,
                  turn
                )
            });
            if (authoringEvidenceMissing(policy, result.toolEvidence).length)
              throw new OptimizationError('optimization_tool_evidence_missing');
            return {
              ...result,
              toolEvidence: result.toolEvidence.map((receipt) => ({ ...receipt }))
            };
          }
        : input.call;
      if (input.kind === 'skill') return call([input.instruction], input.prompt);
      const spec = withInstruction(input.baseline, input.instruction);
      const compiled = compileGraphSource(spec);
      if (!compiled.ok) throw new OptimizationError('optimization_graph_invalid');
      if (spec.executionRequirements.sandbox && !options.graphDriver)
        throw new OptimizationError('optimization_sandbox_unavailable');
      const driver = spec.executionRequirements.sandbox
        ? options.graphDriver!(compiled.plan, input.signal)
        : new GraphDriver(compiled.plan);
      let state = await driver.initial({
        runId: newEntityId(),
        generation: 1,
        value: parseGraphValue(JSON.stringify({ question: input.prompt }))
      });
      const toolEvidence: Record<string, unknown>[] = [];
      let steps = 0,
        totalTokens = 0,
        modelFingerprint = '';
      while (state.status === 'running' && steps++ < 128) {
        input.signal.throwIfAborted();
        state = (await driver.advance(state)).state;
        for (const request of await driver.pendingRequests(state)) {
          if (request.node.kind !== 'AgentStep')
            throw new OptimizationError('optimization_isolated_executor_required');
          const values = JSON.parse(encodeGraphValue(request.input)) as {
            messages: { role: string; content: string }[];
          };
          if (values.messages.length !== 1 || values.messages[0]?.role !== 'user')
            throw new OptimizationError('optimization_graph_input_unsupported');
          const result = await call(
            [
              spec.instructions.system,
              ...spec.instructions.guardrails,
              request.node.config.agentStep.instructions,
              ...(input.baseline.snapshot['skills'] as { text: string }[]).map((s) => s.text)
            ],
            values.messages[0].content
          );
          totalTokens += result.totalTokens;
          toolEvidence.push(...(result.toolEvidence ?? []));
          if (modelFingerprint && modelFingerprint !== result.modelFingerprint)
            throw new OptimizationError('optimization_model_drift');
          modelFingerprint = result.modelFingerprint;
          state = (
            await driver.accept(state, {
              key: request.key,
              runId: request.runId,
              generation: request.generation,
              planDigest: request.planDigest,
              outcome: 'succeeded',
              port: 'success',
              outputs: graphObject([
                [
                  'response',
                  parseGraphValue(JSON.stringify({ text: result.content, tool_calls: [] }))
                ]
              ])
            })
          ).state;
        }
      }
      if (state.status !== 'succeeded' || !state.output)
        throw new OptimizationError('optimization_graph_failed');
      const output = JSON.parse(encodeGraphValue(state.output)) as { answer?: string };
      if (typeof output.answer !== 'string')
        throw new OptimizationError('optimization_graph_output_unsupported');
      return { content: output.answer, totalTokens, modelFingerprint, toolEvidence };
    },
    check(output, check) {
      return checkOutput(output, checkSchema.parse(check));
    },
    async adopt(actor, kind, base, candidate, operationId) {
      await ports.validate(actor, base, kind);
      if (kind === 'skill') {
        const manifest = {
          ...(base.snapshot['manifest'] as SkillManifest),
          instructionTemplate: candidate.instruction
        };
        const { revision } = await skills.publishRevision({
          tenantId: actor.tenantId,
          skillId: base.entityId,
          manifest,
          actor: actor.userId,
          sourceDigest: digest({ operationId, candidate: candidate.digest }),
          expectedLatestRevisionId: base.revisionId
        });
        const pub = await publications.capture(actor.tenantId, revision.id);
        return { entityId: base.entityId, revisionId: revision.id, digest: pub.revisionDigest };
      }
      const spec = withInstruction(base, candidate.instruction);
      const draft = await agents.updateDraft({
        tenantId: actor.tenantId,
        agentId: base.entityId,
        expectedVersion: Number(base.snapshot['draftVersion']),
        spec,
        actor: actor.userId
      });
      const construction = await build.construct(actor, {
        agentId: base.entityId,
        expectedDraftVersion: draft.version,
        idempotencyKey: `optimization:${operationId}`
      });
      if (!construction.run.candidateId || construction.run.status !== 'succeeded')
        throw new OptimizationError('optimization_construction_failed');
      const built = await lifecycle.getCandidate(actor.tenantId, construction.run.candidateId);
      if (canonicalizeSpec(authored(built.canonicalSpec)).digest !== canonicalizeSpec(spec).digest)
        throw new OptimizationError('optimization_candidate_changed');
      await authorize(actor);
      await validateResources(actor, base);
      const admitted = await admission.requestAdmission(actor, {
        agentId: base.entityId,
        candidateId: construction.run.candidateId
      });
      if (admitted.decision.outcome !== 'approved' || !admitted.revision)
        throw new OptimizationError('optimization_admission_denied');
      const currentDraft = await agents.getDraft(actor.tenantId, base.entityId);
      if (currentDraft.version !== draft.version || currentDraft.digest !== draft.digest)
        throw new OptimizationError('optimization_baseline_changed');
      await authorize(actor);
      await validateResources(actor, base);
      await lifecycle.activateForPersonalUse({
        tenantId: actor.tenantId,
        agentId: base.entityId,
        revisionId: admitted.revision.id,
        actor: actor.userId,
        expectedInstallationVersion: Number(base.snapshot['installationVersion'])
      });
      return {
        entityId: base.entityId,
        revisionId: admitted.revision.id,
        digest: admitted.revision.revisionDigest
      };
    },
    async recover(actor, kind, base, candidate, operationId) {
      await authorize(actor);
      await validateResources(actor, base);
      if (kind === 'skill') {
        await ownedSkill(actor, base.entityId);
        const revision = (await skills.listRevisions(actor.tenantId, base.entityId)).find(
          (r) =>
            r.sourceDigest === digest({ operationId, candidate: candidate.digest }) &&
            r.createdBy === actor.userId &&
            !r.revoked
        );
        if (!revision) return undefined;
        if (
          (await skills.readInstruction(actor.tenantId, revision.id)).text !== candidate.instruction
        )
          throw new OptimizationError('optimization_candidate_changed');
        const pub = await publications.capture(actor.tenantId, revision.id);
        return { entityId: base.entityId, revisionId: revision.id, digest: pub.revisionDigest };
      }
      await ownedAgent(actor, base.entityId);
      const construction = await build.findConstruction(actor, {
        agentId: base.entityId,
        idempotencyKey: `optimization:${operationId}`
      });
      if (!construction?.candidateId) return undefined;
      const installed = await lifecycle.resolveInstalledConfig({
        tenantId: actor.tenantId,
        agentId: base.entityId,
        allowGraph: true
      });
      if (installed.revision.candidateId !== construction.candidateId) return undefined;
      if (
        canonicalizeSpec(authored(installed.revision.canonicalSpec)).digest !==
        canonicalizeSpec(withInstruction(base, candidate.instruction)).digest
      )
        throw new OptimizationError('optimization_candidate_changed');
      return {
        entityId: base.entityId,
        revisionId: installed.revision.id,
        digest: installed.revision.revisionDigest
      };
    }
  };
  const service = new OptimizationService(storage.jobs, registry, ports);
  const actorOf = (principal: ExecutionPrincipal, sessionId: string): OptimizationActor => {
    if (principal.subject.kind !== 'user')
      throw new OptimizationError('optimization_session_required');
    return { tenantId: principal.tenantId, userId: principal.subject.id, sessionId };
  };
  return {
    service,
    registry,
    authorize,
    authorizeActor,
    ports,
    async catalog(actor: OptimizationActor) {
      await authorize(actor);
      const suites = await storage.suites(actor);
      return {
        skills: (await skills.listSkills(actor.tenantId))
          .filter(
            (s) => s.createdBy === actor.userId && s.status === 'active' && s.latestRevisionId
          )
          .map((s) => ({ id: s.id, name: s.name })),
        agents: (await agents.listAgents(actor.tenantId))
          .filter((a) => a.createdBy === actor.userId)
          .map((a) => ({ id: a.id, name: a.name })),
        suites: [
          ...(options.evaluation
            ? (await options.evaluation.catalog()).map((p) => ({
                id: p.id,
                name: p.name,
                benchmark: true,
                limitations: p.limitations
              }))
            : []),
          ...suites.map((body) => ({
            id: body.id,
            name: body.name,
            skillId: body.skillId
          }))
        ],
        execution: options.execution
          ? await options.execution.catalog(actor)
          : { tools: [], limitations: ['此宿主未装配隔离工具测试环境。'] },
        supported: {
          objective: 'quality',
          dimension: 'instruction',
          inlineSkills: true,
          simpleModelSkillGraphs: true
        }
      };
    },
    async createSuite(actor: OptimizationActor, input: AkoSuiteInput) {
      await authorize(actor);
      const suite = await ako.createSuite(actor, input);
      return { id: suite.id, name: suite.name };
    },
    commands: {
      async resolve(principal: ExecutionPrincipal, text: string, sessionId?: string) {
        const match = /^\s*\/(agent|skill)-optimize(?:\s+([\s\S]*))?$/.exec(text);
        if (!match || principal.subject.kind !== 'user') return null;
        const kind = match[1] as OptimizationKind;
        const actor = actorOf(principal, sessionId ?? '');
        if (sessionId) await authorize(actor);
        else await authorizeActor(actor);
        const strategy = registry.resolve(kind);
        return {
          type: 'optimization',
          kind,
          pin: strategy.pin,
          textDigest: digest(text),
          requirement: match[2] ?? ''
        };
      },
      async accept(
        principal: ExecutionPrincipal,
        sessionId: string,
        source: { inputId: string; inputSeq: number; text: string },
        sealed: unknown
      ) {
        const binding = sealed as {
          kind: OptimizationKind;
          pin: OptimizationJobPin;
          textDigest: string;
          requirement: string;
        };
        if (binding.textDigest !== digest(source.text))
          throw new OptimizationError('optimization_command_changed');
        const job = await service.accept(
          actorOf(principal, sessionId),
          binding.kind,
          { inputId: source.inputId, inputSeq: source.inputSeq, requirement: binding.requirement },
          binding.pin
        );
        const strategy = await registry.ensure(job.kind, job.pin);
        return (
          (strategy.instruction ? strategy.instruction + '\n' : '') +
          '宿主已固定优化任务和插件版本。向用户自然说明工作和结果；需要说明调用来源时使用插件展示名称和操作名称，不罗列内部函数标识，不机械翻译工具名。全程在本会话操作。先读取优化 catalog，选择用户指定的个人资源和已存在的评测套件，调用 configure 准备卡片。没有套件时提示用户在当前卡片录入开发/独立验证用例，不能捏造隐藏验证集。用户在卡片确认预算后运行；宿主自主生成并评估候选。不得代替用户开始或采用，不调用 question 重复询问。\n' +
          JSON.stringify(optimizationModelView(job))
        );
      }
    },
    async contextNotices(principal: ExecutionPrincipal, sessionId: string) {
      try {
        return [
          '优化任务状态（数据）：' +
            JSON.stringify(
              (await service.list(actorOf(principal, sessionId))).map(optimizationModelView)
            )
        ];
      } catch {
        return [];
      }
    }
  };
}
type OptimizationJobPin = import('@keeco/optimization-runtime').OptimizationPin;

export function combineDevelopmentServices(
  creator: {
    commands: {
      resolve(principal: ExecutionPrincipal, text: string, sessionId?: string): Promise<unknown>;
      accept(
        principal: ExecutionPrincipal,
        sessionId: string,
        source: { inputId: string; inputSeq: number; text: string },
        binding: unknown
      ): Promise<string>;
    };
    contextNotices(principal: ExecutionPrincipal, sessionId: string): Promise<string[]>;
  },
  optimizer: ReturnType<typeof createPersonalOptimizationServices>
) {
  return {
    commands: {
      async resolve(p: ExecutionPrincipal, text: string, sessionId?: string) {
        return (
          (await optimizer.commands.resolve(p, text, sessionId)) ??
          (await creator.commands.resolve(p, text, sessionId))
        );
      },
      async accept(
        p: ExecutionPrincipal,
        s: string,
        source: { inputId: string; inputSeq: number; text: string },
        binding: unknown
      ) {
        return (binding as { type?: string })?.type === 'optimization'
          ? optimizer.commands.accept(p, s, source, binding)
          : creator.commands.accept(p, s, source, binding);
      }
    },
    async contextNotices(p: ExecutionPrincipal, s: string) {
      return [...(await creator.contextNotices(p, s)), ...(await optimizer.contextNotices(p, s))];
    }
  };
}
