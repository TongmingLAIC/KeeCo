import { localizedAsset } from '@keeco/contracts';
import { newEntityId } from '@keeco/ids';
import {
  canonicalizeSpec,
  parseAgentSpec,
  isGraphAgentSpec,
  NATIVE_ARTIFACT_DEPENDENCY
} from '@keeco/agent-platform';
import type { AgentSpec as GraphAgentSpec } from '@keeco/contracts/graph-definition';
import {
  OptimizationError,
  type OptimizationActor,
  type OptimizationBaseline
} from '@keeco/optimization-runtime';
import {
  compileGraphSource,
  GraphDriver,
  encodeGraphValue,
  parseGraphValue,
  graphObject
} from '@keeco/agent-runtime/graph';
import { createAgentOptimizerPlugin, agentOptimizerContribution } from '@keeco/agent-optimizer';
import type { OptimizerModule } from '../../../capabilities/authoring.domains.js';
import { optimizer } from './host.profile.js';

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

export default {
  order: 1,
  value: {
    name: optimizer.name,
    kind: 'agent',
    factory: 'agentOptimizerContribution',
    create: agentOptimizerContribution,
    plugin: createAgentOptimizerPlugin,
    target(host) {
      const {
        agents,
        lifecycle,
        skills,
        publications,
        models,
        build,
        admission,
        authorize,
        validateResources
      } = host;
      const ownedAgent = async (actor: OptimizationActor, id: string) => {
        const agent = await agents.getAgent(actor.tenantId, id);
        if (agent.createdBy !== actor.userId)
          throw new OptimizationError('optimization_target_unavailable');
        return agent;
      };

      return {
        supportsBenchmark: false,
        acceptsSuite: () => false,
        async capture(actor, id) {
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
              ...(spec.authoringExecution && host.execution?.pin
                ? { execution: await host.execution.pin(actor, spec.authoringExecution) }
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
        async validate(actor, base) {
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
        },
        async execute(input) {
          const { call } = input;
          const spec = withInstruction(input.baseline, input.instruction);
          const compiled = compileGraphSource(spec);
          if (!compiled.ok) throw new OptimizationError('optimization_graph_invalid');
          if (spec.executionRequirements.sandbox && !host.graphDriver)
            throw new OptimizationError('optimization_sandbox_unavailable');
          const driver = spec.executionRequirements.sandbox
            ? host.graphDriver!(compiled.plan, input.signal)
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
        async adopt(actor, base, candidate, operationId) {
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
          if (
            canonicalizeSpec(authored(built.canonicalSpec)).digest !== canonicalizeSpec(spec).digest
          )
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
        async recover(actor, base, candidate, operationId) {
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
    }
  } satisfies OptimizerModule
};
