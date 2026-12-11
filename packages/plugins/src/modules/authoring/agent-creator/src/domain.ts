import { assetLocalization } from '@keeco/contracts';
import { localizedAsset } from '@keeco/contracts';
import { newEntityId } from '@keeco/ids';
import {
  canonicalizeSpec,
  isGraphAgentSpec,
  NATIVE_ARTIFACT_DEPENDENCY,
  type AgentAuthoringService,
  type AgentCreationJobContext,
  type AgentLifecycleService,
  type AgentAdmissionService,
  type NativeAgentBuildService,
  type CandidatePluginResolutionService,
  type GraphAgentSpec
} from '@keeco/agent-platform';
import {
  CreatorError,
  creatorDigest,
  creatorActorIdentity,
  type CreatorActor,
  type CreatorArtifact,
  type CreatorCandidate,
  type CreatorDomain,
  type CreatorDraftInput,
  type CreatorDraft
} from '@keeco/creator-runtime';
import { agentCreatorInput } from './input.js';
import { creatorAgentSpec, type CreatorAgentContent, type CreatorAgentResources } from './spec.js';

const contentSchema = agentCreatorInput.omit({ newSkills: true, examples: true });
const missingModelMessage =
  '草稿尚未绑定可发布的模型。请让助手用当前会话的目录模型修订草稿后再测试。若当前模型仅支持对话，请从模型目录选择可用模型。';
type Authoring = {
  key: string;
  content: CreatorAgentContent;
  resources: CreatorAgentResources;
  newSkills: { id: string; digest: string }[];
};

export interface CreatorAgentDomainOptions {
  agents: AgentAuthoringService;
  lifecycle: AgentLifecycleService;
  build: NativeAgentBuildService;
  admission: AgentAdmissionService;
  plugins: CandidatePluginResolutionService;
  authorize(actor: CreatorActor): Promise<void>;
  /** Host reads the original persisted task and its admitted draft intent. */
  creationOrigin?(
    input: CreatorDraftInput,
    mode: 'create' | 'recover'
  ): Promise<AgentCreationJobContext>;
  resources: {
    /** Resolve only resources the principal can use; capture exact installed versions. */
    resolve(actor: CreatorActor, content: CreatorAgentContent): Promise<CreatorAgentResources>;
    /** Revalidate captured versions and permissions; never move a pin to latest here. */
    validate(
      actor: CreatorActor,
      resources: CreatorAgentResources,
      content: CreatorAgentContent
    ): Promise<void>;
  };
  /** Executes the frozen graph with its explicit, private candidate Skill closure. */
  test: CreatorDomain['test'];
  pinExecution?(
    actor: CreatorActor,
    policy: import('@keeco/contracts').AuthoringExecution
  ): Promise<import('@keeco/contracts').AuthoringExecution>;
  /** Proves the dependency receipt resolves to the same bytes as the tested candidate. */
  verifySkillPublication(actor: CreatorActor, artifact: CreatorArtifact): Promise<void>;
}

function context(reference: CreatorDraft): Authoring {
  if (!reference.authoring) throw new CreatorError('creator_authoring_context_missing');
  return reference.authoring as Authoring;
}

function reference(
  spec: GraphAgentSpec,
  id: string,
  version: number,
  authoring: Authoring
): CreatorDraft {
  return {
    kind: 'agent',
    entityId: id,
    ...assetLocalization(spec.metadata),
    name: assetLocalization(spec.metadata).name ?? '',
    summary: assetLocalization(spec.metadata).description ?? '',
    version,
    digest: creatorDigest({ specDigest: canonicalizeSpec(spec).digest, authoring }),
    authoring
  };
}

function mapPublished(spec: GraphAgentSpec, dependencies: CreatorArtifact[]): GraphAgentSpec {
  const mapped = structuredClone(spec);
  for (const artifact of dependencies) {
    const pin = mapped.dependencyRequirements.find(
      (entry) => entry.id === `skill-${artifact.draft.entityId}`
    );
    if (
      !pin ||
      pin.kind !== 'skill' ||
      pin.revisionDigest !== artifact.draft.digest ||
      !artifact.publication ||
      artifact.publication.entityId !== artifact.draft.entityId ||
      artifact.publication.candidateDigest !== artifact.candidate?.digest
    )
      throw new CreatorError('creator_dependency_mapping_invalid');
    pin.revisionDigest = artifact.publication.digest;
  }
  return mapped;
}

/** Reuses authoring → native construction → dependency resolution → server
 * admission → personal activation. Draft candidates never mint releases. */
export function createCreatorAgentDomain(options: CreatorAgentDomainOptions): CreatorDomain {
  const creationOrigin = async (input: CreatorDraftInput, mode: 'create' | 'recover') => {
    if (!input.creation) return undefined;
    if (!options.creationOrigin) throw new CreatorError('creator_creation_origin_unavailable');
    return options.creationOrigin(input, mode);
  };
  const verifyCreation = async (
    input: CreatorDraftInput,
    agentId: string,
    origin: AgentCreationJobContext
  ) => {
    const root = await options.agents.getCreationEvidence(input.actor.tenantId, agentId);
    if (
      !root ||
      root.schemaVersion !== 3 ||
      creatorDigest(root.source) !== creatorDigest(origin.source) ||
      creatorDigest({ scope: root.scope, creator: root.creator, deviceId: root.deviceId }) !==
        creatorDigest(origin.subject)
    )
      throw new CreatorError('creator_creation_evidence_invalid');
    await origin.assertCurrent();
  };
  const owned = async (actor: CreatorActor, id: string) => {
    await options.authorize(actor);
    const agent = await options.agents.getAgent(actor.tenantId, id);
    if (agent.createdBy !== actor.userId) throw new CreatorError('creator_agent_not_owned');
    return options.agents.getDraft(actor.tenantId, id);
  };
  const original = (draft: CreatorDraft): GraphAgentSpec => {
    const authoring = context(draft);
    const spec = creatorAgentSpec(authoring);
    if (reference(spec, draft.entityId, draft.version, authoring).digest !== draft.digest)
      throw new CreatorError('creator_draft_changed');
    return spec;
  };
  const validate = async (
    actor: CreatorActor,
    candidate: CreatorCandidate,
    dependencies: CreatorArtifact[]
  ) => {
    if (
      creatorDigest(candidate.snapshot) !== candidate.digest ||
      creatorDigest(candidate.snapshot['actor']) !== creatorDigest(creatorActorIdentity(actor))
    )
      throw new CreatorError('creator_candidate_changed');
    const authoring = context(candidate.draft);
    if (!authoring.resources.model)
      throw new CreatorError('creator_model_required', missingModelMessage);
    const spec = original(candidate.draft);
    if (creatorDigest(candidate.snapshot['spec']) !== creatorDigest(spec))
      throw new CreatorError('creator_candidate_changed');
    const closure = dependencies.map((entry) => ({
      key: entry.key,
      draft: entry.draft,
      candidate: entry.candidate
    }));
    if (creatorDigest(closure) !== creatorDigest(candidate.snapshot['skills']))
      throw new CreatorError('creator_dependency_changed');
    await options.resources.validate(actor, authoring.resources, authoring.content);
    if (
      candidate.snapshot['evaluationExecution'] &&
      options.pinExecution &&
      spec.authoringExecution &&
      creatorDigest(await options.pinExecution(actor, spec.authoringExecution)) !==
        creatorDigest(candidate.snapshot['evaluationExecution'])
    )
      throw new CreatorError('creator_plugin_version_changed');
    const current = await owned(actor, candidate.draft.entityId);
    const mapped = dependencies.every((entry) => entry.publication)
      ? mapPublished(spec, dependencies)
      : null;
    if (
      current.digest !== canonicalizeSpec(spec).digest &&
      (!mapped || current.digest !== canonicalizeSpec(mapped).digest)
    )
      throw new CreatorError('creator_draft_changed');
    for (const dependency of dependencies)
      if (dependency.publication) await options.verifySkillPublication(actor, dependency);
    return { current, spec, authoring };
  };
  const prepareDraft = async (input: CreatorDraftInput): Promise<Authoring> => {
    await options.authorize(input.actor);
    const content = contentSchema.parse(input.content);
    assertSourceSelection(input, content);
    // The existing personal native publication lane cannot activate a bound
    // workflow. Preserve its limitation explicitly instead of dropping it.
    if (content.workflowId) throw new CreatorError('creator_workflow_publication_unavailable');
    if (input.dependencies.some((entry) => entry.draft.kind !== 'skill'))
      throw new CreatorError('creator_dependency_kind_invalid');
    const resources = await options.resources.resolve(input.actor, content);
    const target = content.target ? await owned(input.actor, content.target.agentId) : undefined;
    if (target && !input.previous && target.version !== content.target!.expectedDraftVersion)
      throw new CreatorError('creator_draft_changed');
    const key = input.previous
      ? context(input.previous).key
      : target
        ? target.spec.metadata.key
        : `creator-${creatorDigest({ actor: creatorActorIdentity(input.actor), operationKey: input.operationKey }).slice(7, 47)}`;
    const authoring: Authoring = {
      key,
      content,
      resources,
      newSkills: input.dependencies.map((entry) => ({
        id: entry.draft.entityId,
        digest: entry.draft.digest
      }))
    };
    return authoring;
  };
  const preparedAuthoring = (input: CreatorDraftInput): Authoring => {
    if (!input.prepared) throw new CreatorError('creator_authoring_context_missing');
    const authoring = input.prepared as Authoring;
    if (
      creatorDigest(authoring.content) !== creatorDigest(contentSchema.parse(input.content)) ||
      creatorDigest(authoring.newSkills) !==
        creatorDigest(
          input.dependencies.map((entry) => ({
            id: entry.draft.entityId,
            digest: entry.draft.digest
          }))
        ) ||
      authoring.key !==
        (input.previous
          ? context(input.previous).key
          : authoring.content.target
            ? authoring.key
            : `creator-${creatorDigest({ actor: creatorActorIdentity(input.actor), operationKey: input.operationKey }).slice(7, 47)}`)
    )
      throw new CreatorError('creator_authoring_context_changed');
    assertSourceSelection(input, authoring.content);
    return authoring;
  };
  function assertSourceSelection(input: CreatorDraftInput, content: CreatorAgentContent) {
    if (content.sourceCandidate && content.target)
      throw new CreatorError(
        'creator_source_target_conflict',
        'An upstream reference applies to a new derived agent, not a target edit'
      );
    if (
      input.previous &&
      creatorDigest(context(input.previous).content.sourceCandidate ?? null) !==
        creatorDigest(content.sourceCandidate ?? null)
    )
      throw new CreatorError('creator_source_changed');
  }
  function verifySource(
    draft: Awaited<ReturnType<AgentAuthoringService['getDraft']>>,
    content: CreatorAgentContent
  ) {
    if (
      content.sourceCandidate &&
      !draft.sourceEvidence?.derivations?.some(
        (source) =>
          source.candidateId === content.sourceCandidate!.id &&
          source.candidateDigest === content.sourceCandidate!.digest
      )
    )
      throw new CreatorError('creator_source_changed');
  }
  return {
    prepareDraft,
    async validateRetainedDraft({ actor, candidate, content, dependencies }) {
      if (
        creatorDigest(contentSchema.parse(content)) !==
        creatorDigest(context(candidate.draft).content)
      )
        throw new CreatorError('creator_published_artifact_changed');
      await validate(actor, candidate, dependencies);
    },
    async prepareAutomaticDraft(input) {
      if (!input.previous) throw new CreatorError('creator_draft_changed');
      await options.authorize(input.actor);
      const before = context(input.previous);
      const content = contentSchema.parse(input.content);
      if (
        creatorDigest({ ...content, instruction: before.content.instruction }) !==
        creatorDigest(before.content)
      )
        throw new CreatorError('creator_optimization_scope_changed');
      await options.resources.validate(input.actor, before.resources, before.content);
      return {
        ...before,
        content,
        newSkills: input.dependencies.map((entry) => ({
          id: entry.draft.entityId,
          digest: entry.draft.digest
        }))
      };
    },
    async recoverDraft(input) {
      await options.authorize(input.actor);
      // Legacy jobs without a frozen context cannot safely re-resolve current model/plugin versions.
      if (!input.prepared) return undefined;
      const authoring = preparedAuthoring(input);
      const agent = input.previous
        ? await options.agents.getAgent(input.actor.tenantId, input.previous.entityId)
        : authoring.content.target
          ? await options.agents.getAgent(input.actor.tenantId, authoring.content.target.agentId)
          : await options.agents.findAgentByCreationKey(
              input.actor.tenantId,
              `creator:${creatorDigest({ actor: creatorActorIdentity(input.actor), operationKey: input.operationKey })}`
            );
      if (!agent) return undefined;
      if (!input.previous && !authoring.content.target) {
        const origin = await creationOrigin(input, 'recover');
        if (origin) await verifyCreation(input, agent.id, origin);
      }
      const draft = await owned(input.actor, agent.id);
      verifySource(draft, authoring.content);
      const spec = creatorAgentSpec(authoring);
      if (draft.digest !== canonicalizeSpec(spec).digest) return undefined;
      return reference(spec, agent.id, draft.version, authoring);
    },
    async save(input) {
      await options.authorize(input.actor);
      const authoring = input.prepared ? preparedAuthoring(input) : await prepareDraft(input);
      await options.resources.validate(input.actor, authoring.resources, authoring.content);
      const spec = creatorAgentSpec(authoring);
      if (!input.previous && authoring.content.target) {
        const target = authoring.content.target;
        const current = await owned(input.actor, target.agentId);
        if (current.version !== target.expectedDraftVersion)
          throw new CreatorError('creator_draft_changed');
        if (current.spec.metadata.key !== authoring.key)
          throw new CreatorError('creator_authoring_context_changed');
        const saved = await options.agents.updateDraft({
          tenantId: input.actor.tenantId,
          agentId: target.agentId,
          expectedVersion: target.expectedDraftVersion,
          spec,
          actor: input.actor.userId
        });
        return reference(spec, saved.agentId, saved.version, authoring);
      }
      if (!input.previous) {
        const origin = await creationOrigin(input, 'create');
        const { agent } = await options.agents.createAgent(
          {
            tenantId: input.actor.tenantId,
            actor: input.actor.userId,
            name: localizedAsset(authoring.content, 'zh-CN').name,
            ...(authoring.content.sourceCandidate
              ? { sourceCandidate: authoring.content.sourceCandidate }
              : {}),
            spec,
            idempotencyKey: `creator:${creatorDigest({ actor: creatorActorIdentity(input.actor), operationKey: input.operationKey })}`
          },
          undefined,
          undefined,
          origin
        );
        if (origin) await verifyCreation(input, agent.id, origin);
        const draft = await owned(input.actor, agent.id);
        verifySource(draft, authoring.content);
        if (draft.digest !== canonicalizeSpec(spec).digest)
          throw new CreatorError('creator_draft_changed');
        return reference(spec, agent.id, draft.version, authoring);
      }
      const current = await owned(input.actor, input.previous.entityId);
      verifySource(current, authoring.content);
      if (current.digest === canonicalizeSpec(spec).digest)
        return reference(spec, current.agentId, current.version, authoring);
      if (
        current.version !== input.previous.version ||
        current.digest !== canonicalizeSpec(original(input.previous)).digest
      )
        throw new CreatorError('creator_draft_changed');
      const saved = await options.agents.updateDraft({
        tenantId: input.actor.tenantId,
        agentId: current.agentId,
        expectedVersion: current.version,
        spec,
        actor: input.actor.userId
      });
      return reference(spec, saved.agentId, saved.version, authoring);
    },
    async freeze({ actor, draft, dependencies }) {
      if (!context(draft).resources.model)
        throw new CreatorError('creator_model_required', missingModelMessage);
      const current = await owned(actor, draft.entityId);
      const spec = original(draft);
      if (current.version !== draft.version || current.digest !== canonicalizeSpec(spec).digest)
        throw new CreatorError('creator_draft_changed');
      if (dependencies.some((entry) => !entry.candidate || !entry.evidence?.passed))
        throw new CreatorError('creator_dependency_tests_required');
      const expected = context(draft).newSkills;
      if (
        creatorDigest(expected) !==
        creatorDigest(
          dependencies.map((entry) => ({ id: entry.draft.entityId, digest: entry.draft.digest }))
        )
      )
        throw new CreatorError('creator_dependency_changed');
      await options.resources.validate(actor, context(draft).resources, context(draft).content);
      const snapshot = {
        schema: 'keeco.creator-agent-candidate/v1',
        actor: creatorActorIdentity(actor),
        spec,
        ...(spec.authoringExecution && options.pinExecution
          ? { evaluationExecution: await options.pinExecution(actor, spec.authoringExecution) }
          : {}),
        resources: context(draft).resources,
        skills: dependencies.map((entry) => ({
          key: entry.key,
          draft: entry.draft,
          candidate: entry.candidate
        }))
      };
      return { id: newEntityId(), draft, snapshot, digest: creatorDigest(snapshot) };
    },
    async test(input) {
      await validate(input.actor, input.candidate, input.dependencies);
      return options.test(input);
    },
    async validate({ actor, candidate, dependencies }) {
      await validate(actor, candidate, dependencies);
    },
    async recoverPublication({ actor, candidate, dependencies, operationKey }) {
      await options.authorize(actor);
      const agent = await options.agents.getAgent(actor.tenantId, candidate.draft.entityId);
      if (agent.createdBy !== actor.userId) throw new CreatorError('creator_agent_not_owned');
      if (
        creatorDigest(candidate.snapshot) !== candidate.digest ||
        creatorDigest(candidate.snapshot['actor']) !== creatorDigest(creatorActorIdentity(actor))
      )
        throw new CreatorError('creator_candidate_changed');
      const spec = mapPublished(original(candidate.draft), dependencies);
      const run = await options.build.findConstruction(actor, {
        agentId: agent.id,
        idempotencyKey: `creator:${creatorDigest({ operationKey, specDigest: canonicalizeSpec(spec).digest })}`
      });
      if (!run?.candidateId) return undefined;
      const revision = (
        await options.agents.listRevisions(actor.tenantId, agent.id, { limit: 200 })
      ).find((entry) => entry.candidateId === run.candidateId && entry.createdBy === actor.userId);
      if (!revision) return undefined;
      const authored = structuredClone(revision.canonicalSpec);
      authored.dependencyRequirements = authored.dependencyRequirements.filter(
        (entry) => !(entry.id === NATIVE_ARTIFACT_DEPENDENCY && entry.kind === 'artifact')
      );
      if (canonicalizeSpec(authored).digest !== canonicalizeSpec(spec).digest)
        throw new CreatorError('creator_candidate_changed');
      let activated = false;
      try {
        const installed = await options.lifecycle.resolveInstalledConfig({
          tenantId: actor.tenantId,
          agentId: agent.id,
          allowGraph: true
        });
        activated =
          installed.revision.id === revision.id && installed.release.audience === 'personal';
      } catch (error) {
        if (
          !(error instanceof Error) ||
          !('code' in error) ||
          typeof error.code !== 'string' ||
          ![
            'agent_installation_not_found',
            'agent_installation_uninstalled',
            'agent_release_revoked',
            'agent_approval_revoked'
          ].includes(error.code)
        )
          throw error;
      }
      return {
        entityId: agent.id,
        revisionId: revision.id,
        digest: revision.revisionDigest,
        candidateDigest: candidate.digest,
        scope: 'personal',
        activated
      };
    },
    async publish({ actor, candidate, dependencies, operationKey }) {
      const checked = await validate(actor, candidate, dependencies);
      const spec = mapPublished(checked.spec, dependencies);
      let draft = checked.current;
      if (draft.digest !== canonicalizeSpec(spec).digest)
        draft = await options.agents.updateDraft({
          tenantId: actor.tenantId,
          agentId: draft.agentId,
          expectedVersion: draft.version,
          spec,
          actor: actor.userId
        });
      const construction = await options.build.construct(actor, {
        agentId: draft.agentId,
        expectedDraftVersion: draft.version,
        idempotencyKey: `creator:${creatorDigest({ operationKey, specDigest: draft.digest })}`
      });
      if (!construction.run.candidateId || construction.run.status !== 'succeeded')
        throw new CreatorError('creator_agent_construction_failed');
      const target = { agentId: draft.agentId, candidateId: construction.run.candidateId };
      const built = await options.lifecycle.getCandidate(actor.tenantId, target.candidateId);
      // Native construction adds its compiler-owned artifact pin; every
      // authored field and all resource pins must still match the review.
      const authored = structuredClone(built.canonicalSpec);
      authored.dependencyRequirements = authored.dependencyRequirements.filter(
        (entry) => !(entry.id === NATIVE_ARTIFACT_DEPENDENCY && entry.kind === 'artifact')
      );
      if (
        !isGraphAgentSpec(authored) ||
        canonicalizeSpec(authored).digest !== canonicalizeSpec(spec).digest
      )
        throw new CreatorError('creator_candidate_changed');
      if (checked.authoring.resources.plugins.length)
        await options.plugins.resolveCandidatePlugins(actor, {
          ...target,
          selections: checked.authoring.resources.plugins.map((entry) => entry.selection)
        });
      await validate(actor, candidate, dependencies);
      const status = await options.lifecycle.admissionStatus(actor.tenantId, target.candidateId);
      if (status === 'revoked') throw new CreatorError('creator_agent_admission_revoked');
      const revisions = await options.agents.listRevisions(actor.tenantId, draft.agentId, {
        limit: 200
      });
      let revision =
        status === 'approved'
          ? revisions.find((entry) => entry.candidateId === target.candidateId)
          : undefined;
      if (!revision) {
        const admitted = await options.admission.requestAdmission(actor, target);
        if (admitted.decision.outcome !== 'approved' || !admitted.revision)
          throw new CreatorError(
            'creator_agent_admission_denied',
            admitted.decision.reasonCodes.join(', ')
          );
        revision = admitted.revision;
      }
      await validate(actor, candidate, dependencies);
      await options.lifecycle.activateForPersonalUse({
        tenantId: actor.tenantId,
        agentId: draft.agentId,
        revisionId: revision.id,
        actor: actor.userId
      });
      return {
        entityId: draft.agentId,
        revisionId: revision.id,
        digest: revision.revisionDigest,
        candidateDigest: candidate.digest,
        scope: 'personal',
        activated: true
      };
    }
  };
}
