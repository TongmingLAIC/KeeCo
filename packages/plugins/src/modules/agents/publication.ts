import { z } from 'zod';
import type { SkillPublicationSource } from '../skills/publication.js';
import { newEntityId } from '@keeco/ids';
import {
  appStoreOwnerSchema,
  appStoreCompositionSchema,
  localizedAssetField,
  type AppStoreOwner,
  type AppStoreItem,
  type AppStoreVersion,
  type Principal
} from '@keeco/contracts';
import {
  AppStoreError,
  appStoreDigest,
  assertSourcePublicationHead,
  descriptionDigest,
  publicationBinding,
  sameOwner,
  validatePublicationEvidence,
  type AppStoreCatalog,
  type AppStorePublicationBinding,
  type AppStoreSourceRecord,
  type AppStoreSourceInput
} from '@keeco/plugin-platform/resources';
import {
  AgentPlatformError,
  AgentLifecycleService,
  readCandidateSourceChain,
  readNativeGraphPlan,
  verifyNativeCandidate,
  verifyAdmissionProof,
  decisionLive,
  releaseDigest,
  isGraphAgentSpec,
  NATIVE_ARTIFACT_DEPENDENCY,
  type AgentPlatformStore,
  type AgentRecord,
  type AgentCreationEvidence,
  type AgentReleaseRecord
} from '@keeco/agent-platform';

const identity = 'keeco.native-agent-builder';
const dependencyBindingsSchema = z
  .array(
    z.strictObject({
      dependencyId: z.string().min(1).max(200),
      itemId: z.uuidv7(),
      versionId: z.uuidv7()
    })
  )
  .max(64)
  .refine(
    (bindings) => new Set(bindings.map((binding) => binding.dependencyId)).size === bindings.length
  );
export type AgentStoreDependencyBinding = z.infer<typeof dependencyBindingsSchema>[number];
function bindingsOf(value: unknown): AgentStoreDependencyBinding[] {
  const parsed = dependencyBindingsSchema.safeParse(value === undefined ? [] : value);
  if (!parsed.success) throw new AppStoreError('app_store_invalid');
  return parsed.data.sort((a, b) =>
    a.dependencyId < b.dependencyId ? -1 : a.dependencyId > b.dependencyId ? 1 : 0
  );
}
export interface AgentPublicationAuthority {
  /** Current domain authoring rights, independently of original creator evidence. */
  authorize(principal: Principal, agent: AgentRecord): Promise<boolean>;
  /** Resolve resource ownership from the original scope and actual identity directory. */
  owner(creation: AgentCreationEvidence, agent: AgentRecord): Promise<AppStoreOwner | null>;
}
function denied(message: string): never {
  throw new AgentPlatformError('agent_admission_forbidden', message);
}

/** Domain artifacts remain domain owned. The store envelope retains references and exact declarations. */
export class AgentPublicationSource {
  constructor(
    private readonly catalog: AppStoreCatalog,
    private readonly store: AgentPlatformStore,
    private readonly authority: AgentPublicationAuthority,
    private readonly skills?: Pick<SkillPublicationSource, 'verifyDependency'> &
      Partial<Pick<SkillPublicationSource, 'verifyInstalledDependency'>>,
    private readonly options: {
      allowGraphPublication?: boolean;
      allowLocalModelDependencies?: boolean;
    } = {}
  ) {}

  /** A local host resolves model pins from its own sealed configuration, so a
   * model requirement needs no store binding there. Other hosts keep the store
   * closure requirement for every non-native, non-skill dependency. */
  private needsStoreBinding(dependency: { id: string; kind: string }): boolean {
    return (
      dependency.id !== NATIVE_ARTIFACT_DEPENDENCY &&
      dependency.kind !== 'skill' &&
      !(this.options.allowLocalModelDependencies && dependency.kind === 'model')
    );
  }

  async authorize(principal: Principal, release: AgentReleaseRecord, owner: AppStoreOwner) {
    return this.authorizeResource(principal, release.tenantId, release.agentId, owner);
  }

  async authorizeResource(
    principal: Principal,
    tenantId: string,
    agentId: string,
    owner: AppStoreOwner
  ) {
    const agent = await this.store.getAgent(tenantId, agentId);
    const creation = await this.store.getCreationEvidence(tenantId, agentId);
    if (!agent || !creation)
      denied('Source ownership is missing; ownership migration is required.');
    if (
      (principal.kind !== 'account' && principal.kind !== 'local-owner') ||
      principal.scope.tenantId !== agent.tenantId ||
      !(await this.authority.authorize(principal, agent))
    )
      denied('Current Agent authoring authority is required.');
    const actual = await this.authority.owner(creation, agent);
    if (!actual || !appStoreOwnerSchema.safeParse(actual).success)
      denied('Source ownership cannot be established; ownership migration is required.');
    if (!sameOwner(actual, owner)) denied('Publication cannot transfer source ownership.');
    if (
      owner.kind !== 'enterprise' &&
      (principal.kind !== owner.kind ||
        (principal.kind === 'account' ? principal.accountId : principal.ownerId) !== owner.id)
    )
      denied('The authenticated source owner is required.');
  }

  private async sourceFacts(
    tenantId: string,
    releaseId: string,
    owner: AppStoreOwner,
    live: boolean
  ) {
    const release = await this.store.getRelease(tenantId, releaseId);
    if (
      !release ||
      release.audience !== 'store' ||
      release.releaseDigest !== releaseDigest(release)
    )
      denied('An explicit store release is required.');
    const agent = await this.store.getAgent(tenantId, release.agentId);
    const revision = await this.store.getRevision(tenantId, release.revisionId);
    if (
      !agent ||
      !revision ||
      revision.agentId !== release.agentId ||
      revision.revisionDigest !== release.revisionDigest ||
      !revision.candidateId ||
      !revision.decisionId
    )
      denied('The exact admitted revision is required.');
    const candidate = await this.store.getCandidate(tenantId, revision.candidateId);
    if (
      !candidate ||
      candidate.agentId !== agent.id ||
      candidate.candidateDigest !== revision.revisionDigest ||
      candidate.behaviorDigest !== revision.behaviorDigest
    )
      denied('Candidate binding is invalid.');
    const chain = await readCandidateSourceChain(this.store, tenantId, candidate.id);
    if (!chain.creation || chain.evidence?.source?.history !== 'recorded')
      denied('Source history is incomplete; source review and migration are required.');
    const actualOwner = await this.authority.owner(chain.creation, agent);
    if (!actualOwner || !sameOwner(owner, actualOwner))
      denied('Source ownership changed or requires migration.');
    if (chain.evidence.source.constructions.length)
      denied('Imported source requires external source verification and scanning.');
    if (chain.evidence.source.derivations?.length)
      denied('Derived source requires upstream publication rights verification.');
    const artifact = await this.store.getCandidateArtifactRevision(tenantId, candidate.id);
    if (!artifact) denied('The native artifact is missing.');
    // Publication mirrors the execution gate in resolveReleaseConfig: a host
    // that admits graph execution (allowGraph) admits the same graph build for
    // publication, with the identical integrity and verifyGraphPlan checks.
    // Hosts without that capability keep the graph-rejection semantics.
    if (this.options.allowGraphPublication && isGraphAgentSpec(candidate.canonicalSpec))
      readNativeGraphPlan(candidate, artifact);
    else verifyNativeCandidate(candidate, artifact, true);
    const configuration = await this.store.getCandidateConfigurationResolution(
      tenantId,
      candidate.id
    );
    // Keep original pins in the envelope. Until domain-to-store dependency adapters exist,
    // unsupported closure is rejected, never silently omitted or declared scan-passed.
    if (
      candidate.canonicalSpec.dependencyRequirements.some((dep) => this.needsStoreBinding(dep)) ||
      chain.evidence.workflowBindings.length ||
      candidate.canonicalSpec.pluginBindings.length ||
      candidate.canonicalSpec.graph.nodes.some((node) => node.kind === 'ArtifactExecution')
    )
      denied(
        'Declared model, skill, workflow or executable dependencies require verified store bindings.'
      );
    const decisions = await this.store.listDecisionsForCandidate(tenantId, candidate.id);
    const decision = decisions.find((row) => row.id === revision.decisionId);
    if (!decision) denied('The original approval is missing.');
    await verifyAdmissionProof(this.store, candidate, decision);
    if (
      live &&
      (!decisionLive(decisions, decision.id, candidate) ||
        (await this.store.getRevocationForRelease(tenantId, release.id)))
    )
      denied('The source release or its exact approval has been revoked.');
    return { release, candidate, artifact, chain, configuration };
  }

  private async verifyDependencies(
    owner: AppStoreOwner,
    facts: Awaited<ReturnType<AgentPublicationSource['sourceFacts']>>,
    bindings: readonly AgentStoreDependencyBinding[],
    installed = false
  ) {
    const requirements = facts.candidate.canonicalSpec.dependencyRequirements
      .filter(
        (dependency) => !this.options.allowLocalModelDependencies || dependency.kind !== 'model'
      )
      .filter((dependency) => dependency.id !== NATIVE_ARTIFACT_DEPENDENCY);
    if (requirements.length !== bindings.length)
      denied('Every admitted dependency needs one explicit store version binding.');
    const versions = new Map<string, string>();
    for (const binding of bindings) {
      if (versions.has(binding.itemId) && versions.get(binding.itemId) !== binding.versionId)
        denied('One application cannot bind conflicting versions of the same dependency.');
      versions.set(binding.itemId, binding.versionId);
    }
    for (const dependency of requirements) {
      const binding = bindings.find((value) => value.dependencyId === dependency.id);
      const pin = facts.configuration?.dependencies.find((value) => value.id === dependency.id);
      if (
        !binding ||
        dependency.kind !== 'skill' ||
        pin?.kind !== 'skill' ||
        pin.revisionDigest !== dependency.revisionDigest ||
        !this.skills
      )
        denied('The admitted Skill dependency and its source verifier are required.');
      const verifier = installed
        ? this.skills.verifyInstalledDependency
        : this.skills.verifyDependency;
      if (!verifier) denied('The installed Skill source verifier is unavailable.');
      await verifier.call(
        this.skills,
        owner,
        {
          tenantId: facts.release.tenantId,
          revisionId: pin.revisionId,
          revisionDigest: pin.revisionDigest
        },
        binding
      );
    }
  }

  /** Preparation requires an eligible publication; no installation or execution
   * permission is created by reading these domain facts. */
  async resolvePublished(owner: AppStoreOwner, itemId: string, versionId: string) {
    const item = await this.catalog.getItem(owner, itemId);
    if (!item?.head.versionId || !(await this.catalog.isVersionPublished(owner, itemId, versionId)))
      throw new AppStoreError('app_store_unpublished');
    const binding = await publicationBinding(this.catalog, owner, itemId, versionId);
    try {
      if (!(await this.verify(binding))) throw new AppStoreError('app_store_admission_denied');
    } catch (error) {
      if (error instanceof AgentPlatformError)
        throw new AppStoreError('app_store_admission_denied', error.message);
      throw error;
    }
    return this.resolveInstalled(owner, itemId, versionId);
  }

  /** Trusted installation adapters only. They must separately prove the original
   * installation/effective revision and current execution authority. This reads
   * exact retained source records and never selects a publication head. */
  async resolveInstalled(owner: AppStoreOwner, itemId: string, versionId: string) {
    const sourceOwner = await this.catalog.getSourceOwner(itemId);
    if (!sourceOwner || !sameOwner(sourceOwner, owner))
      throw new AppStoreError('app_store_forbidden');
    const version = await this.catalog.getVersion(owner, itemId, versionId);
    if (!version || version.revokedAt) throw new AppStoreError('app_store_version_revoked');
    const mapped = await this.catalog.getSource(owner, itemId, versionId);
    if (
      mapped?.sourceClass !== 'developer-tool' ||
      mapped.sourceIdentity !== identity ||
      !mapped.publicationHead ||
      mapped.itemId !== itemId ||
      mapped.versionId !== versionId ||
      descriptionDigest(mapped.artifact) !== version.artifactDigest
    )
      throw new AppStoreError('app_store_source_drift');
    try {
      const envelope = z
        .object({
          tenantId: z.string().min(1).max(128),
          releaseId: z.string().min(1).max(128),
          dependencyBindings: z.unknown().optional()
        })
        .safeParse(JSON.parse(mapped.artifact));
      if (!envelope.success) throw new AppStoreError('app_store_source_drift');
      const dependencies = bindingsOf(envelope.data.dependencyBindings);
      const facts = await this.sourceFacts(
        envelope.data.tenantId,
        envelope.data.releaseId,
        owner,
        true
      );
      await this.verifyDependencies(owner, facts, dependencies, true);
      const runtime = await new AgentLifecycleService(this.store).resolveReleaseConfig({
        tenantId: facts.release.tenantId,
        agentId: facts.release.agentId,
        releaseId: facts.release.id,
        allowGraph: true
      });
      const expected = this.definition(
        facts,
        mapped.item.visibility,
        mapped.predecessor,
        mapped.publicationHead,
        dependencies
      );
      const { itemId: _item, versionId: _version, ...content } = mapped;
      if (
        JSON.stringify(content) !== JSON.stringify(expected) ||
        version.label !== expected.version.label ||
        version.artifactDigest !== expected.version.artifactDigest ||
        appStoreDigest(version.manifest) !== appStoreDigest(expected.version.manifest)
      )
        throw new AppStoreError('app_store_source_drift');
      return {
        ...facts,
        ...runtime,
        itemId,
        versionId,
        artifactDigest: version.artifactDigest,
        dependencyBindings: dependencies
      };
    } catch (error) {
      if (error instanceof AgentPlatformError)
        throw new AppStoreError('app_store_admission_denied', error.message);
      if (error instanceof SyntaxError) throw new AppStoreError('app_store_source_drift');
      throw error;
    }
  }

  /** Retain original Agent domain state through a trusted consumer. The caller
   * must also hold its installation/catalog guard and any Skill source guards;
   * publication visibility never substitutes for installation admission. */
  async withInstalledSource<T>(
    owner: AppStoreOwner,
    itemId: string,
    versionId: string,
    consume: (facts: Awaited<ReturnType<AgentPublicationSource['resolveInstalled']>>) => Promise<T>
  ): Promise<T> {
    if (!this.store.withReadCommitGuard) throw new AppStoreError('app_store_host_unavailable');
    const { tenantId } = (await this.resolveInstalled(owner, itemId, versionId)).release;
    // The guard observes the tenant's Agent state before the facts are read again under it.
    return this.store.withReadCommitGuard(tenantId, async () => {
      const facts = await this.resolveInstalled(owner, itemId, versionId);
      if (facts.release.tenantId !== tenantId) throw new AppStoreError('app_store_source_drift');
      return consume(facts);
    });
  }

  private definition(
    facts: Awaited<ReturnType<AgentPublicationSource['sourceFacts']>>,
    visibility: 'owner' | 'public',
    predecessor: string | null,
    publicationHead?: AppStoreItem['head'],
    dependencyBindings: readonly AgentStoreDependencyBinding[] = []
  ): AppStoreSourceInput {
    const { release, candidate, artifact, chain, configuration } = facts;
    const envelope = JSON.stringify({
      schemaVersion: 1,
      tenantId: release.tenantId,
      agentId: release.agentId,
      releaseId: release.id,
      releaseDigest: release.releaseDigest,
      revisionId: release.revisionId,
      revisionDigest: release.revisionDigest,
      candidateId: candidate.id,
      candidateDigest: candidate.candidateDigest,
      artifactId: artifact.id,
      artifactDigest: artifact.artifactDigest,
      artifactRevisionDigest: artifact.revisionDigest,
      source: chain.evidence,
      creation: chain.creation,
      declarations: candidate.canonicalSpec,
      configuration,
      ...(dependencyBindings.length ? { dependencyBindings } : {})
    });
    return {
      schemaVersion: 2,
      sourceClass: 'developer-tool',
      ...(publicationHead !== undefined ? { publicationHead: { ...publicationHead } } : {}),
      sourceIdentity: identity,
      sourceKey: release.agentId,
      revision: release.id,
      predecessor,
      item: {
        kind: 'agent',
        name: localizedAssetField(
          candidate.canonicalSpec.metadata,
          'name',
          'zh-CN',
          candidate.canonicalSpec.metadata.key
        ),
        summary: '',
        publisherName: chain.creation!.creator.id,
        visibility
      },
      version: {
        label: release.id,
        artifactDigest: descriptionDigest(envelope),
        manifest: dependencyBindings.length
          ? {
              schemaVersion: 2,
              hosts: ['desktop'],
              capabilities: [],
              permissions: [],
              application: { position: 'standalone', display: 'application', domains: [] },
              composition: appStoreCompositionSchema.parse({
                type: 'app-composition-v1',
                provides: [
                  {
                    key: 'primary',
                    kind: 'agent',
                    locator: { kind: 'export', symbol: 'native-agent' }
                  }
                ],
                contains: [],
                requires: Array.from(
                  new Map(
                    dependencyBindings.map(({ itemId, versionId }) => [
                      itemId,
                      { itemId, versionId }
                    ])
                  ).values()
                ),
                uses: [],
                entrypoints: [{ key: 'primary', componentKey: 'primary', action: 'use-in-session' }]
              })
            }
          : { schemaVersion: 1, hosts: ['desktop', 'web'], capabilities: [], permissions: [] }
      },
      artifact: envelope
    };
  }

  async verify(binding: AppStorePublicationBinding) {
    const mapped = await this.catalog.getSource(binding.owner, binding.itemId, binding.versionId);
    if (!mapped || mapped.sourceClass !== 'developer-tool' || mapped.sourceIdentity !== identity)
      return null;
    const envelope = JSON.parse(mapped.artifact) as {
      tenantId: string;
      releaseId: string;
      dependencyBindings?: unknown;
    };
    const dependencies = bindingsOf(envelope.dependencyBindings);
    const facts = await this.sourceFacts(
      envelope.tenantId,
      envelope.releaseId,
      binding.owner,
      true
    );
    await this.verifyDependencies(binding.owner, facts, dependencies);
    const expected = this.definition(
      facts,
      mapped.item.visibility,
      mapped.predecessor,
      mapped.publicationHead,
      dependencies
    );
    const { itemId: _item, versionId: _version, ...content } = mapped;
    if (JSON.stringify(content) !== JSON.stringify(expected)) return null;
    const graph = (
      await publicationBinding(this.catalog, binding.owner, binding.itemId, binding.versionId)
    ).graph;
    if (
      JSON.stringify(graph) !== JSON.stringify(binding.graph) ||
      binding.closureDigest !== appStoreDigest(graph) ||
      binding.artifactDigest !== expected.version.artifactDigest ||
      binding.manifestDigest !== appStoreDigest(expected.version.manifest)
    )
      return null;
    const now = new Date();
    return {
      reference: `agent-release/${facts.release.id}`,
      subject: binding.owner,
      sourceIdentity: identity,
      source: 'developer-tool' as const,
      binding,
      policyVersion: 'native-agent-source-v1',
      issuedAt: now.toISOString(),
      expiresAt: new Date(now.getTime() + 60000).toISOString(),
      revoked: false,
      containsThirdPartyExecutable: false,
      scan: null
    };
  }

  async isPublicationRevoked(itemId: string, versionId: string): Promise<boolean> {
    const owner = await this.catalog.getSourceOwner(itemId);
    const mapped = owner && (await this.catalog.getSource(owner, itemId, versionId));
    if (mapped?.sourceClass !== 'developer-tool' || mapped.sourceIdentity !== identity)
      return false;
    const envelope = JSON.parse(mapped.artifact) as { tenantId: string; releaseId: string };
    return !!(await this.store.getRevocationForRelease(envelope.tenantId, envelope.releaseId));
  }

  /** Same contract is available to later preparation/use consumers. Checks each pinned node. */
  async revalidate(
    _owner: AppStoreOwner,
    graph: readonly { itemId: string; versionId: string }[]
  ): Promise<void> {
    for (const node of graph) {
      const sourceOwner = await this.catalog.getSourceOwner(node.itemId);
      if (!sourceOwner) continue;
      const mapped = await this.catalog.getSource(sourceOwner, node.itemId, node.versionId);
      if (mapped?.sourceClass !== 'developer-tool' || mapped.sourceIdentity !== identity) continue;
      const binding = await publicationBinding(
        this.catalog,
        sourceOwner,
        node.itemId,
        node.versionId
      );
      try {
        if (!(await this.verify(binding))) throw new AppStoreError('app_store_admission_denied');
      } catch (error) {
        if (error instanceof AgentPlatformError)
          throw new AppStoreError('app_store_admission_denied', error.message);
        throw error;
      }
    }
  }

  async publish(input: {
    principal: Principal;
    owner: AppStoreOwner;
    release: AgentReleaseRecord;
    visibility: 'owner' | 'public';
    dependencyBindings?: readonly AgentStoreDependencyBinding[];
  }): Promise<{ item: AppStoreItem; version: AppStoreVersion }> {
    const dependencies = bindingsOf(input.dependencyBindings);
    await this.authorize(input.principal, input.release, input.owner);
    // Existing immutable source mappings are also the durable publication intent.
    let previous: AppStoreSourceRecord | null = null;
    let retainedIntent: AppStoreSourceRecord | null = null;
    let observedHead: AppStoreItem['head'] = { versionId: null, revision: 0 };
    for (const item of await this.catalog.listItems(input.owner, 'agent')) {
      if (!sameOwner(item.owner, input.owner)) continue;
      for (const version of await this.catalog.listVersions(input.owner, item.id)) {
        const mapped = await this.catalog.getSource(input.owner, item.id, version.id);
        if (mapped?.sourceIdentity !== identity || mapped.sourceKey !== input.release.agentId)
          continue;
        observedHead = item.head;
        if (item.head.versionId === version.id) previous = mapped;
        if (mapped.revision !== input.release.id) continue;
        const retainedBindings = bindingsOf(
          (JSON.parse(mapped.artifact) as { dependencyBindings?: unknown }).dependencyBindings
        );
        if (
          mapped.item.visibility !== input.visibility ||
          JSON.stringify(retainedBindings) !== JSON.stringify(dependencies)
        )
          throw new AppStoreError('app_store_idempotency_conflict');
        for (let revision = 1; revision <= item.head.revision; revision++) {
          const receipt = await this.catalog.getAdmission(input.owner, item.id, revision);
          if (
            receipt?.evidence.binding.versionId === version.id &&
            receipt.evidence.source === 'developer-tool'
          )
            return {
              item: { ...item, ...mapped.item, head: { versionId: version.id, revision } },
              version: { ...version, revokedAt: null }
            };
        }
        retainedIntent = mapped;
      }
    }
    if (retainedIntent) assertSourcePublicationHead(retainedIntent, observedHead);
    const facts = await this.sourceFacts(
      input.release.tenantId,
      input.release.id,
      input.owner,
      true
    );
    await this.verifyDependencies(input.owner, facts, dependencies);
    const definition = this.definition(
      facts,
      input.visibility,
      retainedIntent ? retainedIntent.predecessor : (previous?.revision ?? null),
      retainedIntent ? retainedIntent.publicationHead : observedHead,
      dependencies
    );
    const { item, version } = await this.catalog.reserveSource(input.owner, definition);
    if (item.head.versionId === version.id) {
      const accepted = await this.catalog.getAdmission(input.owner, item.id, item.head.revision);
      if (
        accepted?.evidence.source !== 'developer-tool' ||
        accepted.evidence.binding.versionId !== version.id
      )
        throw new AppStoreError('app_store_source_drift');
      return { item, version };
    }
    assertSourcePublicationHead(definition, item.head);
    const binding = await publicationBinding(this.catalog, input.owner, item.id, version.id);
    const evidence = await this.verify(binding);
    validatePublicationEvidence(evidence, binding, new Date(), false);
    try {
      return {
        item: await this.catalog.publishAdmitted(
          input.owner,
          item.id,
          version.id,
          definition.publicationHead!.revision,
          { id: newEntityId(), acceptedAt: new Date().toISOString(), evidence },
          true
        ),
        version
      };
    } catch (error) {
      if (!(error instanceof AppStoreError) || error.code !== 'app_store_revision_conflict')
        throw error;
      // Read the winner's durable acceptance. The retry path never advances an accepted old head.
      return this.publish(input);
    }
  }
}
