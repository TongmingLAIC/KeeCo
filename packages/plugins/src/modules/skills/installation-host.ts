import type { ExternalSkillPublicationSource } from './external-publication.js';
import {
  ResourcePreparationPoller,
  ResourcePreparationWork
} from '../../composition/resource-preparation-poller.js';
import { newEntityId } from '@keeco/ids';
import {
  AppStoreError,
  sameOwner,
  type AppStoreCatalog,
  type AppStoreInstallations
} from '@keeco/plugin-platform/resources';
import {
  APP_STORE_PREPARATION_BINDING_LIMIT,
  type AppStoreOwner,
  type AppStoreInstallation,
  type AppStoreInstallationRevision,
  type AppStoreOperation,
  type AppStorePlan,
  type AppStorePlanInput,
  type AppStorePreparationTarget,
  type AppStorePreparationScope,
  type AppStoreRealizationEvidence
} from '@keeco/contracts';
import type { BoundSkill, ExecutionPrincipal } from '@keeco/agent-runtime';
import { NATIVE_SKILL_PRODUCER, type SkillService } from '@keeco/skills';
import type { SkillPublicationSource } from './publication.js';

export interface NativeSkillHost {
  readonly externalSource?: ExternalSkillPublicationSource;
  readonly owner: AppStoreOwner;
  readonly target: AppStorePreparationTarget;
  readonly tenantId: string;
  /** Trusted root checks current local-owner identity and proof, including delegated access. */
  authorize(principal: ExecutionPrincipal): Promise<boolean>;
  /** Current root lifetime and actual consumer identity, never a catalog-only ready flag. */
  probe(): Promise<{ service: SkillService; incarnation: string }>;
}

/** Explicit installs only. Preparation and consumption share the existing installation ledger. */
export class SkillInstallationHost {
  private closed = false;
  private readonly preparation = new ResourcePreparationWork(
    (verifyLive) => this.work(verifyLive),
    () => this.closed
  );
  private readonly poller = new ResourcePreparationPoller(() => this.preparation.run(false));
  private readonly releaseIncarnation = newEntityId();
  private readonly verifiedRevisions = new Map<string, string>();
  private readonly cachedScopes = new Map<
    string,
    { key: string; supported: AppStorePreparationScope['supported'] }
  >();
  private lastIncarnation: string | undefined;
  constructor(
    private readonly catalog: AppStoreCatalog,
    private readonly installations: AppStoreInstallations,
    private readonly source: SkillPublicationSource,
    readonly host: NativeSkillHost
  ) {}

  private async probe() {
    if (
      this.closed ||
      this.host.owner.kind !== 'local-owner' ||
      this.host.target.kind !== 'local-device' ||
      this.host.target.host !== 'desktop'
    )
      throw new AppStoreError('app_store_host_unavailable');
    const live = await this.host.probe();
    if (this.closed) throw new AppStoreError('app_store_host_unavailable');
    return live;
  }
  private async resolveSupported(
    observed: AppStoreInstallation
  ): Promise<AppStorePreparationScope['supported']> {
    const cacheKey = `${observed.operationId}:${observed.effectiveRevisionId ?? ''}`;
    const cached = this.cachedScopes.get(observed.id);
    if (cached?.key === cacheKey) return cached.supported;
    const supported: AppStorePreparationScope['supported'] = [];
    // A claim must cover one whole operation. The retained graph belongs to recovery,
    // not cleanup: adding it to queued bindings can exceed the ledger's binding limit.
    let candidates: AppStorePreparationScope['supported'] | undefined;
    if (observed.realizationState === 'ready' && observed.effectiveRevisionId) {
      const revision = await this.installations.getRevision(
        this.host.owner,
        observed.effectiveRevisionId
      );
      const plan = revision
        ? await this.installations.getPlan(this.host.owner, revision.planId)
        : null;
      candidates = plan?.graph;
    } else {
      const operation = await this.installations.getOperation(
        this.host.owner,
        observed.operationId
      );
      candidates = operation?.preparationBindings;
    }
    if (!candidates) return supported;
    let cacheable = true;
    for (const candidate of candidates) {
      const sourceOwner = await this.catalog.getSourceOwner(candidate.itemId);
      const mapped =
        sourceOwner &&
        (await this.catalog.getSource(sourceOwner, candidate.itemId, candidate.versionId));
      if (!mapped) cacheable = false;
      if (
        (mapped?.sourceIdentity === NATIVE_SKILL_PRODUCER ||
          (mapped?.sourceIdentity === 'external-upload-v1' && !!this.host.externalSource)) &&
        !supported.some((s) => s.itemId === candidate.itemId && s.versionId === candidate.versionId)
      )
        supported.push({ itemId: candidate.itemId, versionId: candidate.versionId });
    }
    if (cacheable) this.cachedScopes.set(observed.id, { key: cacheKey, supported });
    return supported;
  }
  private async verifySupported(
    owner: AppStoreOwner,
    input: Pick<AppStorePlanInput, 'itemId' | 'versionId' | 'host'>,
    target: AppStorePreparationTarget
  ) {
    if (
      !sameOwner(owner, this.host.owner) ||
      input.host !== 'desktop' ||
      target.host !== this.host.target.host ||
      target.kind !== this.host.target.kind ||
      target.hostId !== this.host.target.hostId
    )
      throw new AppStoreError('app_store_host_unavailable');
    const live = await this.probe();
    const resolver = await this.resolver(input.itemId, input.versionId);
    if (resolver === this.host.externalSource) {
      if (!this.installations.withPreparationCommitGuard)
        throw new AppStoreError('app_store_host_unavailable');
      await this.host.externalSource.inspectPublished(
        owner,
        input.itemId,
        input.versionId,
        live.service
      );
    } else {
      const facts = await resolver.resolvePublished(
        owner,
        input.itemId,
        input.versionId,
        live.service
      );
      if (facts.tenantId !== this.host.tenantId) throw new AppStoreError('app_store_forbidden');
    }
    return { live };
  }
  async requireSupported(
    owner: AppStoreOwner,
    input: Pick<AppStorePlanInput, 'itemId' | 'versionId' | 'host'>,
    target: AppStorePreparationTarget,
    wake = true
  ) {
    const result = await this.verifySupported(owner, input, target);
    if (wake) this.poller.wake();
    return result;
  }
  private async resolver(itemId: string, versionId: string) {
    const sourceOwner = await this.catalog.getSourceOwner(itemId);
    const mapped = sourceOwner && (await this.catalog.getSource(sourceOwner, itemId, versionId));
    if (mapped?.sourceIdentity === NATIVE_SKILL_PRODUCER) return this.source;
    if (mapped?.sourceIdentity === 'external-upload-v1' && this.host.externalSource)
      return this.host.externalSource;
    throw new AppStoreError('app_store_host_unavailable');
  }
  private async installedFacts(
    owner: AppStoreOwner,
    revision: AppStoreInstallationRevision,
    plan: AppStorePlan,
    service: SkillService,
    node: AppStorePlan['graph'][number] = plan.graph[0]!
  ) {
    const implementation = revision.evidence.preparation?.implementations.find(
      (i) =>
        ['keeco-native-inline-skill-v1', 'keeco-scanned-skill-v1'].includes(i.abi) &&
        (i.parts
          ? i.parts.some(
              (part) =>
                part.itemId === node.itemId &&
                part.versionId === node.versionId &&
                part.componentKey === (node.manifest.schemaVersion === 2 ? 'primary' : null)
            )
          : plan.graph.length === 1 && node.manifest.schemaVersion === 1)
    );
    if (!implementation) throw new AppStoreError('app_store_host_unavailable');
    const resolver =
      implementation.abi === 'keeco-scanned-skill-v1' ? this.host.externalSource : this.source;
    if (!resolver) throw new AppStoreError('app_store_host_unavailable');
    const facts = await resolver.resolveInstalled(owner, node.itemId, node.versionId, service);
    if (facts.tenantId !== this.host.tenantId) throw new AppStoreError('app_store_forbidden');
    return { facts, abi: implementation.abi, node };
  }
  private async admitted(owner: AppStoreOwner, id: string, revisionId?: string) {
    if (!sameOwner(owner, this.host.owner)) throw new AppStoreError('app_store_forbidden');
    const live = await this.probe();
    const installation = await this.installations.get(owner, id);
    const effective =
      installation?.effectiveRevisionId &&
      (await this.installations.getRevision(owner, installation.effectiveRevisionId));
    const selected = revisionId
      ? await this.installations.getRevision(owner, revisionId)
      : effective;
    const implementation =
      selected &&
      selected.evidence.preparation?.implementations.find((i) =>
        ['keeco-native-inline-skill-v1', 'keeco-scanned-skill-v1'].includes(i.abi)
      );
    // Host readiness belongs to the local consumer; candidate publication and
    // preparation state never gate an already installed immutable revision.
    if (
      !installation ||
      !selected ||
      !implementation ||
      !effective ||
      !effective.evidence.preparation?.implementations.every(
        (i) => i.incarnation === live.incarnation
      )
    )
      throw new AppStoreError('app_store_host_unavailable');
    const plan = await this.installations.getPlan(owner, selected.planId);
    if (!plan) throw new AppStoreError('app_store_not_found');
    const scope = {
      owner,
      target: this.host.target,
      supported: plan.graph.map(({ itemId, versionId }) => ({ itemId, versionId }))
    };
    const revision = await this.installations.getAdmittedRevision(owner, id, scope, revisionId);
    if (revision?.id !== selected.id) throw new AppStoreError('app_store_host_unavailable');
    const components = [];
    for (const node of plan.graph)
      components.push(await this.installedFacts(owner, revision, plan, live.service, node));
    if (new Set(components.map((component) => component.facts.skillId)).size !== components.length)
      throw new AppStoreError('app_store_admission_denied');
    const current = await this.installations.getAdmittedRevision(owner, id, scope, revisionId);
    if (current?.id !== revision.id || (await this.probe()).incarnation !== live.incarnation)
      throw new AppStoreError('app_store_host_unavailable');
    return { installation, revision, plan, scope, components, live };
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
  async resolveInstallation(
    principal: ExecutionPrincipal,
    id: string,
    skillId?: string,
    installationRevisionId?: string
  ): Promise<BoundSkill> {
    await this.authorize(principal);
    const installation = await this.installations.get(this.host.owner, id);
    const { revision, components } = await this.admitted(
      this.host.owner,
      id,
      installation?.versionPolicy === 'fixed' ? installationRevisionId : undefined
    );
    const selected = skillId
      ? components.find((component) => component.facts.skillId === skillId)
      : components.length === 1
        ? components[0]
        : undefined;
    if (!selected) throw new AppStoreError('app_store_admission_denied');
    const { facts, node } = selected;
    return {
      skillId: facts.skillId,
      revisionId: facts.revisionId,
      revisionSourceDigest: facts.revisionSourceDigest,
      manifestDigest: facts.manifestDigest,
      entryContentDigest: facts.entryContentDigest,
      storeInstallation: {
        installationId: id,
        installationRevisionId: revision.id,
        itemId: node.itemId,
        versionId: node.versionId,
        artifactDigest: facts.artifactDigest,
        publicationDigest: facts.publicationDigest
      }
    };
  }
  async resolveSelection(owner: AppStoreOwner, id: string) {
    const selections = await this.resolveSelections(owner, id);
    if (selections.length !== 1) throw new AppStoreError('app_store_admission_denied');
    return selections[0]!;
  }
  async resolveSelections(owner: AppStoreOwner, id: string) {
    const { components, installation, revision } = await this.admitted(owner, id);
    return components.map(({ facts }) => ({
      skillId: facts.skillId,
      revisionId: facts.revisionId,
      storeInstallationId: id,
      ...(installation.versionPolicy === 'fixed'
        ? { storeInstallationRevisionId: revision.id }
        : {})
    }));
  }
  async assertInstallation(principal: ExecutionPrincipal, pin: BoundSkill) {
    await this.authorize(principal);
    const origin = pin.storeInstallation;
    if (!origin) throw new AppStoreError('app_store_admission_denied');
    const { components } = await this.admitted(
      this.host.owner,
      origin.installationId,
      origin.installationRevisionId
    );
    const selected = components.find(
      ({ node }) => node.itemId === origin.itemId && node.versionId === origin.versionId
    );
    if (!selected) throw new AppStoreError('app_store_admission_denied');
    const { facts } = selected;
    if (
      facts.tenantId !== principal.tenantId ||
      facts.skillId !== pin.skillId ||
      facts.revisionId !== pin.revisionId ||
      facts.revisionSourceDigest !== pin.revisionSourceDigest ||
      facts.manifestDigest !== pin.manifestDigest ||
      facts.entryContentDigest !== pin.entryContentDigest ||
      facts.artifactDigest !== origin.artifactDigest ||
      facts.publicationDigest !== origin.publicationDigest
    )
      throw new AppStoreError('app_store_source_drift');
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
  private async work(verifyLive = true): Promise<boolean> {
    const installations = (await this.installations.list(this.host.owner)).filter(
      (row) => row.realizationState !== 'uninstalled'
    );
    const activeIds = new Set(installations.map((row) => row.id));
    for (const key of this.verifiedRevisions.keys())
      if (!activeIds.has(key)) this.verifiedRevisions.delete(key);
    for (const key of this.cachedScopes.keys())
      if (!activeIds.has(key)) this.cachedScopes.delete(key);
    const pendingOwned: Array<{
      installationId: string;
      supported: AppStorePreparationScope['supported'];
    }> = [];
    const readyOwned: Array<{
      installation: AppStoreInstallation;
      supported: AppStorePreparationScope['supported'];
    }> = [];
    for (const installation of installations) {
      if (this.closed) return false;
      const pending =
        installation.realizationState === 'pending' ||
        installation.realizationState === 'uninstalling';
      const readyCandidate =
        installation.desiredState === 'enabled' &&
        installation.realizationState === 'ready' &&
        !!installation.effectiveRevisionId &&
        installation.target?.hostId === this.host.target.hostId;
      if (!pending && !readyCandidate) {
        this.verifiedRevisions.delete(installation.id);
        continue;
      }
      if (pending) this.verifiedRevisions.delete(installation.id);
      const supported = await this.resolveSupported(installation);
      if (!supported.length) {
        this.verifiedRevisions.delete(installation.id);
        continue;
      }
      if (pending) pendingOwned.push({ installationId: installation.id, supported });
      else if (readyCandidate && supported.some((s) => s.itemId === installation.itemId))
        readyOwned.push({ installation, supported });
    }
    if (!pendingOwned.length && !readyOwned.length) return false;
    const workItems = [...pendingOwned];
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
        // Restart recovery re-prepares through the ledger; never silently accepts an old process receipt.
        for (const { installation, supported } of readyOwned) {
          if (this.closed) return workItems.length > pendingOwned.length;
          const cacheKey = `${installation.effectiveRevisionId}:${live.incarnation}`;
          if (this.verifiedRevisions.get(installation.id) === cacheKey) continue;
          const revision = await this.installations.getRevision(
            this.host.owner,
            installation.effectiveRevisionId!
          );
          if (
            revision &&
            revision.evidence.preparation?.implementations.some(
              (i) => i.incarnation === live.incarnation
            )
          ) {
            this.verifiedRevisions.set(installation.id, cacheKey);
            continue;
          }
          if (!revision) continue;
          const plan = await this.installations.getPlan(this.host.owner, revision.planId);
          if (!plan) continue;
          try {
            for (const node of plan.graph)
              await this.installedFacts(this.host.owner, revision, plan, live.service, node);
            await this.installations.control(this.host.owner, installation.id, {
              action: 'enable',
              expectedRevision: installation.controlRevision,
              idempotencyKey: `skill-host-recover:${live.incarnation}:${installation.id}:${revision.id}`
            });
            workItems.push({ installationId: installation.id, supported });
          } catch (error) {
            // A revoked source stays unavailable; it must not block other installations' cleanup.
            if (!(error instanceof AppStoreError)) throw error;
          }
        }
      }
    }
    const recoveredCount = workItems.length - pendingOwned.length;
    if (this.closed || !workItems.length) return recoveredCount > 0;
    const batches: Array<{
      installationIds: string[];
      supported: AppStorePreparationScope['supported'];
    }> = [];
    let batchSupported: AppStorePreparationScope['supported'] = [];
    let batchKeys = new Set<string>();
    let batchInstallationIds: string[] = [];
    for (const { installationId, supported } of workItems) {
      let additions = supported.filter(
        (item) => !batchKeys.has(`${item.itemId}:${item.versionId}`)
      );
      if (
        batchInstallationIds.length > 0 &&
        batchSupported.length + additions.length > APP_STORE_PREPARATION_BINDING_LIMIT
      ) {
        batches.push({ installationIds: batchInstallationIds, supported: batchSupported });
        batchInstallationIds = [];
        batchSupported = [];
        batchKeys = new Set<string>();
        additions = supported;
      }
      for (const item of additions) {
        batchKeys.add(`${item.itemId}:${item.versionId}`);
        batchSupported.push(item);
      }
      batchInstallationIds.push(installationId);
    }
    if (batchInstallationIds.length > 0)
      batches.push({ installationIds: batchInstallationIds, supported: batchSupported });
    let active = recoveredCount > 0;
    for (const batch of batches) {
      if (this.closed) break;
      const scope: AppStorePreparationScope = {
        owner: this.host.owner,
        target: this.host.target,
        supported: batch.supported
      };
      for (const installationId of batch.installationIds) {
        if (this.closed) break;
        const operation = await this.installations.claimPreparation(10_000, scope, installationId);
        if (!operation) continue;
        active = true;
        await this.prepare(operation, scope);
      }
    }
    return active;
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
    try {
      const cleanup = operation.action === 'disable' || operation.action === 'uninstall';
      let incarnation = this.releaseIncarnation;
      const implementations: NonNullable<
        AppStoreRealizationEvidence['preparation']
      >['implementations'] = [];
      const composed = operation.preparationBindings!.some(
        (binding) => binding.components !== undefined
      );
      const implementation = (
        abi: string,
        current: string,
        bindings: NonNullable<typeof operation.preparationBindings>
      ) => ({
        entryId: 'keeco-plugin-resources',
        name: '@keeco/plugin-platform/resources',
        version: '1',
        abi,
        incarnation: current,
        ...(composed
          ? {
              parts: bindings.flatMap((binding) =>
                (binding.components?.length
                  ? binding.components.map((part) => part.key)
                  : [null]
                ).map((componentKey) => ({
                  itemId: binding.itemId,
                  versionId: binding.versionId,
                  componentKey
                }))
              )
            }
          : {})
      });
      if (cleanup)
        implementations.push(
          implementation(
            'keeco-native-skill-release-v1',
            incarnation,
            operation.preparationBindings!
          )
        );
      if (!cleanup) {
        const plan =
          operation.planId && (await this.installations.getPlan(scope.owner, operation.planId));
        if (!plan) throw new AppStoreError('app_store_not_found');
        const installation = await this.installations.get(scope.owner, operation.installationId);
        const retained =
          installation?.effectiveRevisionId &&
          (await this.installations.getRevision(scope.owner, installation.effectiveRevisionId));
        const retainedPlan =
          retained && (await this.installations.getPlan(scope.owner, retained.planId));
        const recovering =
          operation.action === 'enable' &&
          retained &&
          retainedPlan &&
          JSON.stringify(retainedPlan.graph) === JSON.stringify(plan.graph);
        for (const node of plan.graph) {
          let abi = 'keeco-native-inline-skill-v1';
          if (recovering && retained) {
            const consumer = await this.probe();
            const installed = await this.installedFacts(
              scope.owner,
              retained,
              plan,
              consumer.service,
              node
            );
            incarnation = consumer.incarnation;
            abi = installed.abi;
          } else {
            const supported = await this.requireSupported(
              scope.owner,
              { itemId: node.itemId, versionId: node.versionId, host: plan.host },
              scope.target,
              false
            );
            incarnation = supported.live.incarnation;
            const resolver = await this.resolver(node.itemId, node.versionId);
            if (resolver === this.host.externalSource) {
              if (!this.installations.withPreparationCommitGuard)
                throw new AppStoreError('app_store_host_unavailable');
              await this.installations.withPreparationCommitGuard(operation, scope, () =>
                resolver.preparePublished(
                  scope.owner,
                  node.itemId,
                  node.versionId,
                  supported.live.service
                )
              );
              abi = 'keeco-scanned-skill-v1';
            }
          }
          const binding = operation.preparationBindings!.find(
            (part) => part.itemId === node.itemId && part.versionId === node.versionId
          );
          if (!binding) throw new AppStoreError('app_store_receipt_invalid');
          implementations.push(implementation(abi, incarnation, [binding]));
        }
        const current = await this.probe();
        if (implementations.some((value) => value.incarnation !== current.incarnation))
          throw new AppStoreError('app_store_host_unavailable');
      }
      if (
        this.closed ||
        !lease ||
        !(await this.installations.renewPreparation(operation.id, operation.attempt, 10_000, scope))
      )
        return;
      const complete = () =>
        this.installations.completePreparation(
          operation.id,
          operation.attempt,
          {
            kind: 'cordis',
            reference: `keeco-native-skill/${incarnation}`,
            preparation: {
              owner: operation.owner,
              target: scope.target,
              operationId: operation.id,
              installationId: operation.installationId,
              attempt: operation.attempt,
              controlRevision: operation.controlRevision,
              planId: operation.planId,
              bindings: operation.preparationBindings!,
              implementations
            }
          },
          scope
        );
      if (cleanup) await complete();
      else {
        const consumer = await this.probe();
        if (implementations.some((value) => value.incarnation !== consumer.incarnation))
          throw new AppStoreError('app_store_host_unavailable');
        await consumer.service.withReadCommitGuard(this.host.tenantId, async () => {
          // Re-read every actual source inside the retained owner-state guard.
          // This includes restart recovery without depending on market availability.
          for (const binding of operation.preparationBindings!) {
            const resolver = await this.resolver(binding.itemId, binding.versionId);
            const facts = await resolver.resolveInstalled(
              scope.owner,
              binding.itemId,
              binding.versionId,
              consumer.service
            );
            if (facts.tenantId !== this.host.tenantId)
              throw new AppStoreError('app_store_forbidden');
          }
          if (this.closed || (await this.probe()).incarnation !== consumer.incarnation)
            throw new AppStoreError('app_store_host_unavailable');
          return complete();
        });
      }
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
    this.poller.dispose();
    await this.preparation.wait();
  }
}
