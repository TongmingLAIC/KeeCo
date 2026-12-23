import { newEntityId } from '@keeco/ids';
import {
  AppStoreError,
  sameOwner,
  type AppStoreCatalog,
  type AppStoreInstallations
} from '@keeco/plugin-platform/resources';
import type {
  AppStoreOwner,
  AppStorePlanInput,
  AppStorePlan,
  AppStoreInstallation,
  AppStoreInstallationRevision,
  AppStorePreparationScope,
  AppStorePreparationTarget,
  AppStoreOperation,
  AppStoreRealizationEvidence
} from '@keeco/contracts';
import type {
  AgentPinAuthority,
  BoundAgent,
  BoundSkill,
  ExecutionPrincipal
} from '@keeco/agent-runtime';
import { NATIVE_SKILL_PRODUCER } from '@keeco/contracts';
import type { AgentPublicationSource } from './publication.js';
import type { SkillDependencySource, SkillConsumer } from './skill-dependency.js';
import {
  ResourcePreparationPoller,
  ResourcePreparationWork
} from '../../composition/resource-preparation-poller.js';

export const agentSourceIdentity = 'keeco.native-agent-builder';
const agentAbi = 'keeco-native-agent-v1';
const skillAbi = 'keeco-native-inline-skill-v1';
type AgentFacts = Awaited<ReturnType<AgentPublicationSource['resolveInstalled']>>;

export interface NativeAgentHost {
  readonly owner: AppStoreOwner;
  readonly target: AppStorePreparationTarget;
  readonly tenantId: string;
  authorize(principal: ExecutionPrincipal): Promise<boolean>;
  /** Root verifies its actual Agent executor, Skill consumer and current Cordis lifetime. */
  probe(): Promise<{ service: SkillConsumer; incarnation: string }>;
  /** Root retains the real host lifecycle through reads and final database commits. */
  withRuntime<T>(
    lifecycle: { readonly active: boolean; onDispose(callback: () => void): () => void },
    task: () => Promise<T>
  ): Promise<T>;
}

export interface InstalledAgentConsumption {
  installation: AppStoreInstallation;
  revision: AppStoreInstallationRevision;
  agent: AgentFacts;
  skills: BoundSkill[];
}

/** The existing store ledger owns preparation and all instances. No Agent-domain
 * installation is created. Root/execution adapters must explicitly consume this port. */
export class AgentInstallationHost {
  private closed = false;
  private readonly preparation = new ResourcePreparationWork(
    (verifyLive) => this.work(verifyLive),
    () => this.closed
  );
  private readonly poller = new ResourcePreparationPoller(() => this.preparation.run(false));
  private readonly releaseIncarnation = newEntityId();
  private readonly listeners = new Set<() => void>();
  private readonly verifiedRevisions = new Map<string, string>();
  private readonly cachedScopes = new Map<
    string,
    { key: string; scope: AppStorePreparationScope | null }
  >();
  private lastIncarnation: string | undefined;
  constructor(
    private readonly catalog: AppStoreCatalog,
    private readonly installations: AppStoreInstallations,
    private readonly source: AgentPublicationSource,
    private readonly skillSource: SkillDependencySource | undefined,
    readonly host: NativeAgentHost
  ) {}

  private async probe() {
    if (
      this.closed ||
      this.host.owner.kind !== 'local-owner' ||
      this.host.target.kind !== 'local-device' ||
      this.host.target.host !== 'desktop' ||
      !this.installations.withUseCommitGuard
    )
      throw new AppStoreError('app_store_host_unavailable');
    const live = await this.host.probe();
    if (this.closed) throw new AppStoreError('app_store_host_unavailable');
    return live;
  }
  private async authorize(principal: ExecutionPrincipal) {
    if (
      principal.tenantId !== this.host.tenantId ||
      principal.localOwnerAuthentication?.ownerId !== this.host.owner.id ||
      principal.localOwnerAuthentication.deviceId !== this.host.target.hostId ||
      !(await this.host.authorize(principal))
    )
      throw new AppStoreError('app_store_forbidden');
  }
  async requireSupported(
    owner: AppStoreOwner,
    input: Pick<AppStorePlanInput, 'itemId' | 'versionId' | 'host'>,
    target: AppStorePreparationTarget
  ) {
    if (
      !sameOwner(owner, this.host.owner) ||
      input.host !== 'desktop' ||
      target.kind !== this.host.target.kind ||
      target.host !== this.host.target.host ||
      target.hostId !== this.host.target.hostId
    )
      throw new AppStoreError('app_store_host_unavailable');
    const live = await this.probe();
    const facts = await this.source.resolvePublished(owner, input.itemId, input.versionId);
    if (facts.release.tenantId !== this.host.tenantId)
      throw new AppStoreError('app_store_forbidden');
    for (const binding of facts.dependencyBindings) {
      if (!this.skillSource) throw new AppStoreError('app_store_host_unavailable');
      const skill = await this.skillSource.resolvePublished(
        owner,
        binding.itemId,
        binding.versionId,
        live.service
      );
      if (skill.tenantId !== this.host.tenantId) throw new AppStoreError('app_store_forbidden');
    }
    this.poller.wake();
  }
  private scope(plan: AppStorePlan): AppStorePreparationScope {
    return {
      owner: this.host.owner,
      target: this.host.target,
      supported: plan.graph.map(({ itemId, versionId }) => ({ itemId, versionId }))
    };
  }
  private async readGraph(plan: AppStorePlan, service: SkillConsumer, published: boolean) {
    const agent = await this.source[published ? 'resolvePublished' : 'resolveInstalled'](
      this.host.owner,
      plan.itemId,
      plan.versionId
    );
    if (agent.release.tenantId !== this.host.tenantId)
      throw new AppStoreError('app_store_forbidden');
    const root = plan.graph.find(
      (node) => node.itemId === plan.itemId && node.versionId === plan.versionId
    );
    if (!root || root.artifactDigest !== agent.artifactDigest)
      throw new AppStoreError('app_store_source_drift');
    const dependencies = new Map(
      agent.dependencyBindings.map((binding) => [binding.itemId, binding.versionId])
    );
    if (plan.graph.length !== dependencies.size + 1)
      throw new AppStoreError('app_store_admission_denied');
    const skills = [];
    for (const node of plan.graph) {
      if (node === root) continue;
      if (dependencies.get(node.itemId) !== node.versionId)
        throw new AppStoreError('app_store_admission_denied');
      if (!this.skillSource) throw new AppStoreError('app_store_host_unavailable');
      const facts = await this.skillSource[published ? 'resolvePublished' : 'resolveInstalled'](
        this.host.owner,
        node.itemId,
        node.versionId,
        service
      );
      if (facts.tenantId !== this.host.tenantId || facts.artifactDigest !== node.artifactDigest)
        throw new AppStoreError('app_store_source_drift');
      skills.push({ node, facts });
    }
    if (new Set(skills.map(({ facts }) => facts.skillId)).size !== skills.length)
      throw new AppStoreError('app_store_admission_denied');
    return { agent, skills };
  }
  private async retainGraph<T>(
    plan: AppStorePlan,
    task: (
      facts: Awaited<ReturnType<AgentInstallationHost['readGraph']>>,
      incarnation: string
    ) => Promise<T>
  ) {
    const active = () => !this.closed;
    return this.host.withRuntime(
      {
        get active() {
          return active();
        },
        onDispose: (callback) => {
          this.listeners.add(callback);
          return () => {
            this.listeners.delete(callback);
          };
        }
      },
      async () => {
        const live = await this.probe();
        return this.source.withInstalledSource(
          this.host.owner,
          plan.itemId,
          plan.versionId,
          (agent) => {
            const consume = async () => {
              const facts = await this.readGraph(plan, live.service, false);
              const result = await task(facts, live.incarnation);
              if ((await this.probe()).incarnation !== live.incarnation)
                throw new AppStoreError('app_store_host_unavailable');
              return result;
            };
            return agent.dependencyBindings.length
              ? live.service.withReadCommitGuard(this.host.tenantId, consume)
              : consume();
          }
        );
      }
    );
  }
  private receiptCovers(revision: AppStoreInstallationRevision, plan: AppStorePlan) {
    const implementations = revision.evidence.preparation?.implementations;
    return (
      !!implementations?.length &&
      plan.graph.every((node) =>
        implementations.some(
          (implementation) =>
            implementation.abi === (node.itemId === plan.itemId ? agentAbi : skillAbi) &&
            (implementation.parts
              ? implementation.parts.some(
                  (part) =>
                    part.itemId === node.itemId &&
                    part.versionId === node.versionId &&
                    part.componentKey === (node.manifest.schemaVersion === 2 ? 'primary' : null)
                )
              : plan.graph.length === 1 && node.manifest.schemaVersion === 1)
        )
      )
    );
  }
  private async admitted(owner: AppStoreOwner, id: string, revisionId?: string) {
    if (!sameOwner(owner, this.host.owner)) throw new AppStoreError('app_store_forbidden');
    const live = await this.probe();
    const installation = await this.installations.get(this.host.owner, id);
    const effective =
      installation?.effectiveRevisionId &&
      (await this.installations.getRevision(this.host.owner, installation.effectiveRevisionId));
    const selected = revisionId
      ? await this.installations.getRevision(this.host.owner, revisionId)
      : effective;
    if (
      !installation ||
      !effective ||
      !selected ||
      !effective.evidence.preparation?.implementations.length ||
      !effective.evidence.preparation.implementations.every(
        (implementation) => implementation.incarnation === live.incarnation
      )
    )
      throw new AppStoreError('app_store_host_unavailable');
    const plan = await this.installations.getPlan(this.host.owner, selected.planId);
    if (!plan || !this.receiptCovers(selected, plan))
      throw new AppStoreError('app_store_host_unavailable');
    const scope = this.scope(plan);
    const admitted = await this.installations.getAdmittedRevision(
      this.host.owner,
      id,
      scope,
      revisionId
    );
    if (admitted?.id !== selected.id) throw new AppStoreError('app_store_operation_stale');
    return { live, installation, selected, plan, scope };
  }
  /** Owner-scoped references only; Session independently resolves the execution principal and pins. */
  async resolveSelection(owner: AppStoreOwner, id: string) {
    const { live, installation, selected, plan, scope } = await this.admitted(owner, id);
    return this.retainGraph(plan, async (facts, incarnation) => {
      if (incarnation !== live.incarnation) throw new AppStoreError('app_store_host_unavailable');
      return this.installations.withUseCommitGuard!(installation, scope, async () => {
        if ((await this.installations.getAdmittedRevision(owner, id, scope))?.id !== selected.id)
          throw new AppStoreError('app_store_operation_stale');
        return {
          agentId: facts.agent.release.agentId,
          agentInstallationId: id,
          ...(installation.versionPolicy === 'fixed'
            ? { agentInstallationRevisionId: selected.id }
            : {}),
          skills: []
        };
      });
    });
  }
  /** Revision references are checked against this installation and its current controls.
   * New selections apply the version policy before entering this guarded consumer. */
  async consumeInstallation<T>(
    principal: ExecutionPrincipal,
    id: string,
    consume: (value: InstalledAgentConsumption) => Promise<T>,
    revisionId?: string
  ): Promise<T> {
    await this.authorize(principal);
    const { live, installation, selected, plan, scope } = await this.admitted(
      this.host.owner,
      id,
      revisionId
    );
    return this.retainGraph(plan, async (facts, incarnation) => {
      if (incarnation !== live.incarnation) throw new AppStoreError('app_store_host_unavailable');
      await this.authorize(principal);
      return this.installations.withUseCommitGuard!(
        installation,
        scope,
        async () => {
          const skills: BoundSkill[] = facts.skills.map(({ node, facts: skill }) => ({
            skillId: skill.skillId,
            revisionId: skill.revisionId,
            revisionSourceDigest: skill.revisionSourceDigest,
            manifestDigest: skill.manifestDigest,
            entryContentDigest: skill.entryContentDigest,
            storeInstallation: {
              installationId: id,
              installationRevisionId: selected.id,
              itemId: node.itemId,
              versionId: node.versionId,
              artifactDigest: skill.artifactDigest,
              publicationDigest: skill.publicationDigest
            }
          }));
          const result = await consume({
            installation,
            revision: selected,
            agent: facts.agent,
            skills
          });
          // Force a guarded read even when the callback only produced an in-memory value.
          if (
            (await this.installations.getAdmittedRevision(this.host.owner, id, scope, selected.id))
              ?.id !== selected.id
          )
            throw new AppStoreError('app_store_operation_stale');
          await this.authorize(principal);
          return result;
        },
        selected.id
      );
    });
  }
  private boundAgent(value: InstalledAgentConsumption): BoundAgent {
    const { agent, installation, revision } = value;
    return {
      agentId: agent.release.agentId,
      installationId: installation.id,
      installationVersion: installation.controlRevision,
      releaseId: agent.release.id,
      revisionId: agent.revision.id,
      revisionDigest: agent.revision.revisionDigest,
      candidateId: agent.candidate.id,
      candidateDigest: agent.candidate.candidateDigest,
      behaviorDigest: agent.candidate.behaviorDigest,
      decisionId: agent.decision.id,
      compilerVersion: agent.candidate.compilerVersion,
      storeInstallation: {
        installationRevisionId: revision.id,
        itemId: agent.itemId,
        versionId: agent.versionId,
        artifactDigest: agent.artifactDigest
      }
    };
  }
  private assertPin(value: InstalledAgentConsumption, pin: BoundAgent) {
    const current = this.boundAgent(value);
    if (
      !pin.storeInstallation ||
      (
        [
          'agentId',
          'installationId',
          'releaseId',
          'revisionId',
          'revisionDigest',
          'candidateId',
          'candidateDigest',
          'behaviorDigest',
          'decisionId',
          'compilerVersion'
        ] as const
      ).some((key) => current[key] !== pin[key]) ||
      (['installationRevisionId', 'itemId', 'versionId', 'artifactDigest'] as const).some(
        (key) => current.storeInstallation![key] !== pin.storeInstallation![key]
      )
    )
      throw new AppStoreError('app_store_source_drift');
  }
  /** Adapter selection only. A store pin never falls back to an old domain installation. */
  async resolve(input: Parameters<AgentPinAuthority['resolveInstalledRelease']>[0]) {
    if (!input.installationId) {
      if (input.pinned?.storeInstallation) throw new AppStoreError('app_store_admission_denied');
      return null;
    }
    const installation = await this.installations.get(this.host.owner, input.installationId);
    if (!installation) {
      if (input.pinned?.storeInstallation) throw new AppStoreError('app_store_not_found');
      return null;
    }
    const principal = input.principal;
    if (!principal || principal.tenantId !== input.tenantId)
      throw new AppStoreError('app_store_forbidden');
    return this.consumeInstallation(
      principal,
      installation.id,
      async (value) => {
        if (value.agent.release.agentId !== input.agentId)
          throw new AppStoreError('app_store_admission_denied');
        if (input.pinned) this.assertPin(value, input.pinned);
        return {
          ...value.agent,
          installation: {
            id: installation.id,
            version: value.installation.controlRevision,
            releaseId: value.agent.release.id
          },
          configurationActor: principal.subject.id,
          storeInstallation: this.boundAgent(value).storeInstallation!,
          installedSkills: value.skills
        };
      },
      input.pinned?.storeInstallation?.installationRevisionId ??
        (installation.versionPolicy === 'fixed' ? input.installationRevisionId : undefined)
    );
  }
  async withBindingCommitGuard<T>(
    principal: ExecutionPrincipal,
    pin: BoundAgent,
    task: () => Promise<T>,
    options?: { newAdmission: boolean }
  ): Promise<T> {
    if (!pin.storeInstallation) throw new AppStoreError('app_store_admission_denied');
    return this.consumeInstallation(
      principal,
      pin.installationId,
      async (value) => {
        this.assertPin(value, pin);
        if (
          options?.newAdmission &&
          ((value.installation.versionPolicy !== 'fixed' &&
            value.installation.effectiveRevisionId !==
              pin.storeInstallation!.installationRevisionId) ||
            value.installation.controlRevision !== pin.installationVersion)
        )
          throw new AppStoreError('app_store_operation_stale');
        return task();
      },
      pin.storeInstallation.installationRevisionId
    );
  }
  async resolveSkillInstallation(
    principal: ExecutionPrincipal,
    id: string,
    skillId?: string,
    installationRevisionId?: string
  ): Promise<BoundSkill> {
    const installation = await this.installations.get(this.host.owner, id);
    return this.consumeInstallation(
      principal,
      id,
      async ({ skills }) => {
        const selected = skillId
          ? skills.find((pin) => pin.skillId === skillId)
          : skills.length === 1
            ? skills[0]
            : undefined;
        if (!selected) throw new AppStoreError('app_store_admission_denied');
        return selected;
      },
      installation?.versionPolicy === 'fixed' ? installationRevisionId : undefined
    );
  }
  async assertSkillInstallation(principal: ExecutionPrincipal, pin: BoundSkill): Promise<void> {
    const origin = pin.storeInstallation;
    if (!origin) throw new AppStoreError('app_store_admission_denied');
    await this.consumeInstallation(
      principal,
      origin.installationId,
      async ({ skills }) => {
        const selected = skills.find((entry) => entry.skillId === pin.skillId);
        if (
          !selected ||
          (
            ['revisionId', 'revisionSourceDigest', 'manifestDigest', 'entryContentDigest'] as const
          ).some((key) => selected[key] !== pin[key]) ||
          (
            [
              'installationId',
              'installationRevisionId',
              'itemId',
              'versionId',
              'artifactDigest',
              'publicationDigest'
            ] as const
          ).some((key) => selected.storeInstallation![key] !== origin[key])
        )
          throw new AppStoreError('app_store_source_drift');
      },
      origin.installationRevisionId
    );
  }
  start() {
    if (!this.closed) this.poller.start();
  }
  wake() {
    this.poller.wake();
  }
  async tick(): Promise<void> {
    await this.preparation.run(true);
  }
  private async resolveScope(
    installation: AppStoreInstallation
  ): Promise<AppStorePreparationScope | null> {
    const cacheKey = `${installation.operationId}:${installation.effectiveRevisionId ?? ''}`;
    const cached = this.cachedScopes.get(installation.id);
    if (cached?.key === cacheKey) return cached.scope;
    const operation = await this.installations.getOperation(
      this.host.owner,
      installation.operationId
    );
    if (!operation) return null;
    if (!operation.preparationBindings?.length) {
      this.cachedScopes.set(installation.id, { key: cacheKey, scope: null });
      return null;
    }
    const supported: AppStorePreparationScope['supported'] = [];
    let rootIdentity: string | undefined;
    let missingSource = false;
    for (const binding of operation.preparationBindings) {
      const owner = await this.catalog.getSourceOwner(binding.itemId);
      const mapped =
        owner && (await this.catalog.getSource(owner, binding.itemId, binding.versionId));
      if (!mapped) missingSource = true;
      if (binding.itemId === installation.itemId) rootIdentity = mapped?.sourceIdentity;
      if (
        mapped?.sourceIdentity === agentSourceIdentity ||
        mapped?.sourceIdentity === NATIVE_SKILL_PRODUCER
      )
        supported.push({ itemId: binding.itemId, versionId: binding.versionId });
    }
    const scope: AppStorePreparationScope | null =
      rootIdentity === agentSourceIdentity &&
      supported.some((node) => node.itemId === installation.itemId)
        ? { owner: this.host.owner, target: this.host.target, supported }
        : null;
    if (!missingSource) this.cachedScopes.set(installation.id, { key: cacheKey, scope });
    return scope;
  }
  private async work(verifyLive = true): Promise<boolean> {
    const installations = (await this.installations.list(this.host.owner)).filter(
      (row) => row.realizationState !== 'uninstalled'
    );
    const activeIds = new Set(installations.map((row) => row.id));
    for (const key of this.verifiedRevisions.keys())
      if (!activeIds.has(key)) this.verifiedRevisions.delete(key);
    for (const key of this.cachedScopes.keys())
      if (!activeIds.has(key)) this.cachedScopes.delete(key);
    const pendingWork: Array<{
      installation: AppStoreInstallation;
      scope: AppStorePreparationScope;
    }> = [];
    const readyOwned: Array<{
      installation: AppStoreInstallation;
      scope: AppStorePreparationScope;
    }> = [];
    for (const installation of installations) {
      if (this.closed) return false;
      const pending =
        installation.realizationState === 'pending' ||
        installation.realizationState === 'uninstalling';
      const readyCandidate =
        installation.desiredState === 'enabled' &&
        installation.realizationState === 'ready' &&
        !!installation.effectiveRevisionId;
      if (!pending && !readyCandidate) {
        this.verifiedRevisions.delete(installation.id);
        continue;
      }
      if (pending) this.verifiedRevisions.delete(installation.id);
      const scope = await this.resolveScope(installation);
      if (!scope) {
        this.verifiedRevisions.delete(installation.id);
        continue;
      }
      if (pending) pendingWork.push({ installation, scope });
      else if (readyCandidate) readyOwned.push({ installation, scope });
    }
    if (!readyOwned.length && !pendingWork.length) return false;
    let active = false;
    const toClaim = new Map<
      string,
      { installation: AppStoreInstallation; scope: AppStorePreparationScope }
    >();
    if (readyOwned.length) {
      const needsProbe =
        verifyLive ||
        this.lastIncarnation === undefined ||
        readyOwned.some(
          ({ installation }) =>
            this.verifiedRevisions.get(installation.id) !==
            `${installation.effectiveRevisionId}:${this.lastIncarnation}`
        );
      const live = needsProbe ? await this.probe().catch(() => null) : null;
      if (live) {
        if (this.lastIncarnation !== live.incarnation) {
          this.verifiedRevisions.clear();
          this.lastIncarnation = live.incarnation;
        }
        for (const { installation, scope } of readyOwned) {
          if (this.closed) return active;
          const cacheKey = `${installation.effectiveRevisionId}:${live.incarnation}`;
          if (this.verifiedRevisions.get(installation.id) === cacheKey) continue;
          if (await this.recover(installation, live)) {
            active = true;
            toClaim.set(installation.id, { installation, scope });
          }
        }
      }
    }
    for (const entry of pendingWork) toClaim.set(entry.installation.id, entry);
    for (const { installation, scope } of toClaim.values()) {
      if (this.closed) return active;
      const claimed = await this.installations.claimPreparation(10_000, scope, installation.id);
      if (claimed) {
        active = true;
        await this.prepare(claimed, scope);
      }
    }
    return active;
  }
  private async recover(
    installation: AppStoreInstallation,
    live: { service: SkillConsumer; incarnation: string }
  ): Promise<boolean> {
    if (
      installation.desiredState !== 'enabled' ||
      installation.realizationState !== 'ready' ||
      !installation.effectiveRevisionId
    )
      return false;
    const revision = await this.installations.getRevision(
      this.host.owner,
      installation.effectiveRevisionId
    );
    if (!revision) return false;
    const implementations = revision.evidence.preparation?.implementations;
    if (
      implementations?.length &&
      implementations.every((implementation) => implementation.incarnation === live.incarnation)
    ) {
      this.verifiedRevisions.set(
        installation.id,
        `${installation.effectiveRevisionId}:${live.incarnation}`
      );
      return false;
    }
    const plan = await this.installations.getPlan(this.host.owner, revision.planId);
    if (!plan || !this.receiptCovers(revision, plan)) return false;
    try {
      await this.readGraph(plan, live.service, false);
      await this.installations.control(this.host.owner, installation.id, {
        action: 'enable',
        expectedRevision: installation.controlRevision,
        idempotencyKey: `agent-host-recover:${live.incarnation}:${installation.id}:${revision.id}`
      });
      return true;
    } catch (error) {
      if (!(error instanceof AppStoreError)) throw error;
      return false;
    }
  }
  private evidence(
    operation: AppStoreOperation,
    scope: AppStorePreparationScope,
    incarnation: string,
    rootItemId: string | null
  ): AppStoreRealizationEvidence {
    return {
      kind: 'cordis',
      reference: `keeco-native-agent/${incarnation}`,
      preparation: {
        owner: operation.owner,
        target: scope.target,
        operationId: operation.id,
        installationId: operation.installationId,
        attempt: operation.attempt,
        controlRevision: operation.controlRevision,
        planId: operation.planId,
        bindings: operation.preparationBindings!,
        implementations: operation.preparationBindings!.map((binding) => ({
          entryId: 'keeco-plugin-resources',
          name: '@keeco/plugin-platform/resources',
          version: '1',
          abi:
            rootItemId === null
              ? 'keeco-native-agent-release-v1'
              : binding.itemId === rootItemId
                ? agentAbi
                : skillAbi,
          incarnation,
          parts: (binding.components?.length
            ? binding.components.map((part) => part.key)
            : [null]
          ).map((componentKey) => ({
            itemId: binding.itemId,
            versionId: binding.versionId,
            componentKey
          }))
        }))
      }
    };
  }
  private async prepare(operation: AppStoreOperation, scope: AppStorePreparationScope) {
    let lease = true;
    let renewal: Promise<void> | undefined;
    const timer = setInterval(() => {
      if (!renewal)
        renewal = this.installations
          .renewPreparation(operation.id, operation.attempt, 10_000, scope)
          .then(
            (valid) => {
              lease &&= valid;
            },
            () => {
              lease = false;
            }
          )
          .finally(() => {
            renewal = undefined;
          });
    }, 2000);
    timer.unref();
    const finish = async (incarnation: string, rootItemId: string | null) => {
      if (
        this.closed ||
        !lease ||
        !(await this.installations.renewPreparation(operation.id, operation.attempt, 10_000, scope))
      )
        return;
      await this.installations.completePreparation(
        operation.id,
        operation.attempt,
        this.evidence(operation, scope, incarnation, rootItemId),
        scope
      );
    };
    try {
      if (operation.action === 'disable' || operation.action === 'uninstall')
        return await finish(this.releaseIncarnation, null);
      const plan =
        operation.planId && (await this.installations.getPlan(this.host.owner, operation.planId));
      if (!plan) throw new AppStoreError('app_store_not_found');
      const installation = await this.installations.get(this.host.owner, operation.installationId);
      const revision =
        installation?.effectiveRevisionId &&
        (await this.installations.getRevision(this.host.owner, installation.effectiveRevisionId));
      const retainedPlan =
        revision && (await this.installations.getPlan(this.host.owner, revision.planId));
      const recovering =
        operation.action === 'enable' &&
        retainedPlan &&
        JSON.stringify(retainedPlan.graph) === JSON.stringify(plan.graph);
      if (!recovering) await this.readGraph(plan, (await this.probe()).service, true);
      await this.retainGraph(plan, async (_facts, incarnation) => finish(incarnation, plan.itemId));
    } catch (error) {
      if (!this.closed && lease)
        await this.installations.failPreparation(
          operation.id,
          operation.attempt,
          error instanceof AppStoreError ? error.code : 'app_store_host_unavailable',
          scope
        );
    } finally {
      clearInterval(timer);
      await renewal;
    }
  }
  async dispose() {
    this.closed = true;
    for (const listener of this.listeners) listener();
    this.poller.dispose();
    await this.preparation.wait();
  }
}
