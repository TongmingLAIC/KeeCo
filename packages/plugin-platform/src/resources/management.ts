import {
  appStorePlanInputSchema,
  appStoreConfigurationGraphInputSchema,
  type AppStoreConfigurationGraphInput,
  appStoreBrowseQuerySchema,
  appStoreKindForCategory,
  appStoreSessionSelectionSchema,
  appStoreSessionSelectionInputSchema,
  appStoreUsageQuerySchema,
  appStoreUsageSchema,
  appStoreUninstallImpactSchema,
  type AppStoreUsage,
  type AppStoreUsageQuery,
  type AppStoreUninstallImpact,
  type AppStoreInstallation,
  type AppStoreOperation,
  type AppStoreSessionSelection,
  type AppStoreOwner,
  type AppStoreItem,
  type AppStoreVersion,
  type AppStorePlanInput,
  type AppStorePlan,
  type AppStoreControlInput,
  type AppStoreSettings,
  type AppStorePreparationTarget,
  type AppStoreApplication,
  type CapabilityOrigin
} from '@keeco/contracts';
import { AppStoreError, type AppStoreCatalog } from './catalog.js';
import type { AppStoreInstallations } from './installations.js';
import { sameOwner, storeItemOrigin } from './admission.js';

export interface AppStoreSecretUse {
  itemId: string;
  configurationKey: string;
  secretRef: string;
}
interface CatalogPresentation {
  application?: AppStoreApplication;
  compositionTypes?: ('agent' | 'skill' | 'workflow' | 'model' | 'plugin')[];
  catalogListed?: false;
  brandKey?: 'feishu';
}
export interface AppStoreManagementAdapters {
  insights?: {
    usage(installation: AppStoreInstallation, query: AppStoreUsageQuery): Promise<AppStoreUsage>;
    uninstallImpact(installation: AppStoreInstallation): Promise<AppStoreUninstallImpact>;
  };
  host?: {
    /** Read-only resolution. Must not prepare, recover, create a Session or execute a Run. */
    sessionSelection?(
      owner: AppStoreOwner,
      installationId: string
    ): Promise<AppStoreSessionSelection>;
    inspectFeishuCalendars?(owner: AppStoreOwner, installationId: string): Promise<boolean>;
    /** Read-only validation of the resolved configuration against the original
     * host identities. Repeated at commit; grants no execution or resource access. */
    validatePlan?(plan: AppStorePlan): Promise<void>;
    /** Signals discovery after a queued operation is durable. */
    onOperationQueued?(operation: AppStoreOperation): void;
    /** Capability probe only. Configuration and version policy belong to plan validation. */
    requireSupported?(
      owner: AppStoreOwner,
      input: Pick<AppStorePlanInput, 'itemId' | 'versionId' | 'host'>,
      target: AppStorePreparationTarget
    ): Promise<void>;
    resolve(
      owner: AppStoreOwner,
      host: AppStorePlanInput['host']
    ): Promise<AppStorePreparationTarget | null>;
  };
  /** Live source authority for every locked graph node, also consumed by preparation/use. */
  source?: {
    isAgentPublicationRevoked?(itemId: string, versionId: string): Promise<boolean>;
    revalidate(
      owner: AppStoreOwner,
      graph: readonly { itemId: string; versionId: string }[]
    ): Promise<void>;
  };
  /** Must verify current membership, account authentication assurance and management permission. */
  enterprise?: {
    authorize(accountId: string, enterpriseId: string, authentication: unknown): Promise<boolean>;
  };
  secrets?: {
    authorize(
      owner: AppStoreOwner,
      references: readonly string[],
      uses: readonly AppStoreSecretUse[]
    ): Promise<boolean>;
  };
}
export class AppStoreManagementService {
  constructor(
    private readonly catalog: AppStoreCatalog,
    private readonly installations: AppStoreInstallations,
    private readonly adapters: AppStoreManagementAdapters
  ) {}
  async resolveOwner(
    principal: { owner: AppStoreOwner; authentication?: unknown },
    enterpriseId?: string
  ): Promise<AppStoreOwner> {
    if (!enterpriseId) return principal.owner;
    if (principal.owner.kind !== 'account') throw new AppStoreError('app_store_forbidden');
    if (!this.adapters.enterprise) throw new AppStoreError('app_store_unavailable');
    let allowed: boolean;
    try {
      allowed = await this.adapters.enterprise.authorize(
        principal.owner.id,
        enterpriseId,
        principal.authentication
      );
    } catch {
      throw new AppStoreError('app_store_unavailable');
    }
    if (!allowed) throw new AppStoreError('app_store_forbidden');
    return { kind: 'enterprise', id: enterpriseId };
  }
  async browse(owner: AppStoreOwner, query: unknown) {
    const input = appStoreBrowseQuerySchema.parse(query),
      result: ({
        item: AppStoreItem;
        version: AppStoreVersion;
        installAvailable?: boolean;
        origin?: CapabilityOrigin;
      } & CatalogPresentation)[] = [];
    const categoryKind = input.category ? appStoreKindForCategory(input.category) : undefined;
    if (input.kind && categoryKind !== undefined && input.kind !== categoryKind)
      throw new AppStoreError('app_store_invalid');
    const position =
      input.category === 'builtin-app'
        ? 'builtin'
        : input.category === 'os-app'
          ? 'os'
          : input.category === 'external-app'
            ? 'external'
            : undefined;
    const items = (
      await this.catalog.listItems(owner, input.kind ?? (position ? undefined : categoryKind))
    ).sort((a, b) => a.id.localeCompare(b.id));
    for (const item of items) {
      if (input.after && item.id <= input.after) continue;
      if (
        input.publisher &&
        !item.publisherName.toLocaleLowerCase().includes(input.publisher.toLocaleLowerCase())
      )
        continue;
      if (!item.head.versionId) continue;
      const version = await this.catalog.getVersion(owner, item.id, item.head.versionId);
      if (!version || !(await this.isCatalogVersionAvailable(item, version))) continue;
      const presentation = await this.catalogPresentation(owner, item, version);
      if (presentation.catalogListed === false && input.kind !== 'agent' && input.kind !== 'skill')
        continue;
      if (position && presentation.application?.position !== position) continue;
      const text = [
        item.name,
        item.summary,
        ...version.manifest.capabilities.flatMap((c) => [c.key, c.name, ...c.operations])
      ]
        .join(' ')
        .toLocaleLowerCase();
      if (input.search && !text.includes(input.search.toLocaleLowerCase())) continue;
      result.push(
        presentation.application?.position === 'builtin' ||
          presentation.application?.position === 'os'
          ? await this.detailVersion(owner, item, version, presentation)
          : {
              item,
              version,
              origin: storeItemOrigin(item, owner, presentation.application?.position),
              ...presentation
            }
      );
      if (result.length >= input.limit) break;
    }
    return result;
  }
  private async isCatalogVersionAvailable(item: AppStoreItem, version: AppStoreVersion) {
    if (version.revokedAt) return false;
    return (
      item.kind !== 'agent' ||
      !(await this.adapters.source?.isAgentPublicationRevoked?.(item.id, version.id))
    );
  }

  /** Browse presentation does not rewrite immutable descriptions or retire existing grants. */
  private async catalogPresentation(
    owner: AppStoreOwner,
    item: AppStoreItem,
    version: AppStoreVersion
  ): Promise<CatalogPresentation> {
    if (item.kind === 'system-app' || item.kind === 'os-app') {
      const sourceOwner = await this.catalog.getSourceOwner(item.id);
      const source =
        sourceOwner && (await this.catalog.getSource(sourceOwner, item.id, version.id));
      if (
        source?.sourceIdentity === 'keeco.native-descriptions' ||
        source?.sourceIdentity === 'keeco.os-descriptions'
      )
        return { catalogListed: false };
    }
    if (version.manifest.schemaVersion === 2) {
      return {
        application: structuredClone(version.manifest.application),
        compositionTypes: await this.deliveredTypes(owner, item, version),
        ...(version.manifest.application.display === 'component'
          ? { catalogListed: false as const }
          : {})
      };
    }
    const application: AppStoreApplication = {
      position:
        item.kind === 'system-app'
          ? 'builtin'
          : item.kind === 'os-app'
            ? 'os'
            : item.kind === 'external-app'
              ? 'external'
              : 'standalone',
      display: 'application',
      domains: []
    };
    // v1 declares one direct technical type. Dependencies are not composition.
    if (
      item.kind === 'agent' ||
      item.kind === 'skill' ||
      item.kind === 'workflow' ||
      item.kind === 'model' ||
      item.kind === 'plugin'
    ) {
      return { application, compositionTypes: [item.kind] };
    }
    if (item.kind !== 'external-app') return { application };
    // Call only after the requesting owner has passed item/version visibility checks.
    const sourceOwner = await this.catalog.getSourceOwner(item.id);
    const source = sourceOwner && (await this.catalog.getSource(sourceOwner, item.id, version.id));
    if (source?.sourceIdentity !== 'keeco.native-descriptions') return { application };
    if (source.sourceKey === 'http-service')
      return { application: { ...application, display: 'component' }, catalogListed: false };
    if (source.sourceKey === 'feishu')
      return {
        application: { ...application, display: 'component' },
        brandKey: 'feishu',
        catalogListed: false
      };
    return { application };
  }
  /** Read-only projection of delivered parts. Requires/uses never contribute labels. */
  private async deliveredTypes(owner: AppStoreOwner, item: AppStoreItem, version: AppStoreVersion) {
    const types = new Set<NonNullable<CatalogPresentation['compositionTypes']>[number]>();
    const seen = new Map<string, string>(),
      active = new Set<string>();
    const visit = async (current: AppStoreItem, value: AppStoreVersion): Promise<void> => {
      if (active.has(current.id) || (seen.has(current.id) && seen.get(current.id) !== value.id))
        throw new AppStoreError('app_store_dependency_invalid');
      if (seen.has(current.id)) return;
      if (seen.size >= 128) throw new AppStoreError('app_store_dependency_invalid');
      seen.set(current.id, value.id);
      active.add(current.id);
      if (value.manifest.schemaVersion === 1) {
        if (
          current.kind === 'agent' ||
          current.kind === 'skill' ||
          current.kind === 'workflow' ||
          current.kind === 'model' ||
          current.kind === 'plugin'
        )
          types.add(current.kind);
      } else {
        for (const part of value.manifest.composition.provides) types.add(part.kind);
        for (const ref of value.manifest.composition.contains) {
          const child = await this.catalog.getItem(owner, ref.itemId);
          const childVersion = await this.catalog.getVersion(owner, ref.itemId, ref.versionId);
          if (!child || !childVersion) throw new AppStoreError('app_store_not_found');
          if (childVersion.revokedAt) throw new AppStoreError('app_store_version_revoked');
          if (
            !child.head.versionId ||
            !(await this.catalog.isVersionPublished(owner, ref.itemId, ref.versionId))
          )
            throw new AppStoreError('app_store_unpublished');
          await visit(child, childVersion);
        }
      }
      active.delete(current.id);
    };
    await visit(item, version);
    return [...types];
  }
  /** Advisory management read. Never prepares, activates or resolves an execution binding. */
  async updates(owner: AppStoreOwner): Promise<{ itemIds: string[] }> {
    const itemIds = new Set<string>();
    for (const installation of await this.installations.list(owner)) {
      if (
        installation.realizationState === 'uninstalled' ||
        installation.realizationState === 'uninstalling' ||
        !installation.effectiveRevisionId
      )
        continue;
      const item = await this.catalog.getItem(owner, installation.itemId);
      if (!item?.head.versionId) continue;
      const revision = await this.installations.getRevision(
        owner,
        installation.effectiveRevisionId
      );
      const plan = revision && (await this.installations.getPlan(owner, revision.planId));
      if (!plan || plan.versionId === item.head.versionId) continue;
      const current = await this.catalog.getVersion(owner, item.id, plan.versionId);
      const candidate = await this.catalog.getVersion(owner, item.id, item.head.versionId);
      if (
        !current ||
        !candidate ||
        candidate.createdAt < current.createdAt ||
        !(await this.isCatalogVersionAvailable(item, candidate))
      )
        continue;
      const presentation = await this.catalogPresentation(owner, item, candidate);
      if (presentation.catalogListed === false || presentation.application?.position === 'builtin')
        continue;
      itemIds.add(item.id);
    }
    return { itemIds: [...itemIds] };
  }
  async detail(owner: AppStoreOwner, id: string) {
    const item = await this.catalog.getItem(owner, id);
    if (!item?.head.versionId) throw new AppStoreError('app_store_not_found');
    const version = await this.catalog.getVersion(owner, id, item.head.versionId);
    if (!version || !(await this.isCatalogVersionAvailable(item, version)))
      throw new AppStoreError('app_store_not_found');
    return this.detailVersion(
      owner,
      item,
      version,
      await this.catalogPresentation(owner, item, version)
    );
  }
  private async detailVersion(
    owner: AppStoreOwner,
    item: AppStoreItem,
    version: AppStoreVersion,
    presentation: CatalogPresentation
  ) {
    const installationHosts: AppStorePlanInput['host'][] = [];
    for (const host of new Set(version.manifest.hosts)) {
      try {
        const target = await this.adapters.host?.resolve(owner, host);
        if (target?.host === host && this.adapters.host?.requireSupported) {
          await this.adapters.host.requireSupported(
            owner,
            {
              itemId: item.id,
              versionId: version.id,
              host
            },
            target
          );
          installationHosts.push(host);
        }
      } catch {
        /* Unsupported or unavailable hosts do not make catalog content unreadable. */
      }
    }
    return {
      item,
      version,
      installAvailable: installationHosts.length > 0,
      installationHosts,
      origin: storeItemOrigin(item, owner, presentation.application?.position),
      productManaged:
        item.kind === 'system-app' && (await this.catalog.hasNativeProvenance(owner, item.id)),
      ...presentation
    };
  }
  async sessionSelection(owner: AppStoreOwner, id: string, maxSkills = 1, allowAgent = false) {
    appStoreSessionSelectionInputSchema.parse({ maxSkills, allowAgent });
    this.required(await this.installations.get(owner, id));
    if (!this.adapters.host?.sessionSelection)
      throw new AppStoreError('app_store_host_unavailable');
    const selection = appStoreSessionSelectionSchema.parse(
      await this.adapters.host.sessionSelection(owner, id)
    );
    if ((selection.agentId !== undefined && !allowAgent) || selection.skills.length > maxSkills)
      throw new AppStoreError('app_store_selection_unsupported');
    return selection;
  }
  async managedItems(owner: AppStoreOwner) {
    return (await this.catalog.listItems(owner)).filter((i) => sameOwner(i.owner, owner));
  }
  async managedItem(owner: AppStoreOwner, id: string) {
    const item = await this.catalog.getItem(owner, id);
    if (!item || !sameOwner(item.owner, owner)) throw new AppStoreError('app_store_not_found');
    return item;
  }
  async managementDetail(owner: AppStoreOwner, id: string) {
    const item = await this.managedItem(owner, id);
    const versions = await this.catalog.listVersions(owner, id);
    const mutable = !(await this.catalog.hasNativeProvenance(owner, id));
    return {
      item,
      versions,
      actions: {
        withdraw: mutable,
        revokeVersion: mutable
      }
    };
  }
  async managedVersion(owner: AppStoreOwner, id: string, versionId: string) {
    await this.managedItem(owner, id);
    return this.required(await this.catalog.getVersion(owner, id, versionId));
  }
  async withdraw(owner: AppStoreOwner, id: string, revision: number) {
    await this.requireMutable(owner, id);
    return this.catalog.withdraw(owner, id, revision, true);
  }
  async revoke(owner: AppStoreOwner, id: string, versionId: string, revision: number) {
    await this.requireMutable(owner, id);
    return this.catalog.revokeVersion(owner, id, versionId, revision, true);
  }
  admission(owner: AppStoreOwner, id: string, revision: number) {
    return this.catalog.getAdmission(owner, id, revision);
  }
  async configurationGraph(
    owner: AppStoreOwner,
    input: AppStoreConfigurationGraphInput,
    trustedTarget?: AppStorePreparationTarget
  ) {
    const parsed = appStoreConfigurationGraphInputSchema.parse(input);
    await this.rejectProductManaged(owner, parsed.itemId);
    const target = trustedTarget ?? (await this.adapters.host?.resolve(owner, parsed.host));
    if (!target) throw new AppStoreError('app_store_host_unavailable');
    await this.adapters.host?.requireSupported?.(owner, parsed, target);
    const result = await this.installations.configurationGraph(owner, parsed, target);
    await this.adapters.source?.revalidate(owner, result.graph);
    return result;
  }

  async createPlan(
    owner: AppStoreOwner,
    input: AppStorePlanInput,
    trustedTarget?: AppStorePreparationTarget,
    excludeItemId?: string
  ) {
    const parsed = appStorePlanInputSchema.parse(input);
    await this.rejectProductManaged(owner, parsed.itemId);
    const target = trustedTarget ?? (await this.adapters.host?.resolve(owner, parsed.host));
    if (!target) throw new AppStoreError('app_store_host_unavailable');
    await this.adapters.host?.requireSupported?.(
      owner,
      { itemId: parsed.itemId, versionId: parsed.versionId, host: parsed.host },
      target
    );
    await this.checkSecrets(
      owner,
      parsed.configuration.map((c) => ({ itemId: c.itemId, settings: c.values }))
    );
    const plan = await this.installations.createPlan(owner, parsed, target, excludeItemId);
    await this.adapters.source?.revalidate(owner, plan.graph);
    await this.adapters.host?.validatePlan?.(plan);
    return plan;
  }
  async plan(owner: AppStoreOwner, id: string) {
    return this.required(await this.installations.getPlan(owner, id));
  }
  async commit(owner: AppStoreOwner, id: string, key: string) {
    await this.rejectProductManaged(owner, (await this.plan(owner, id)).itemId);
    const replay = await this.installations.replayCommit(owner, id, key);
    if (replay) return replay;
    const plan = await this.plan(owner, id);
    await this.adapters.source?.revalidate(owner, plan.graph);
    await this.checkSecrets(owner, plan.graph);
    await this.adapters.host?.validatePlan?.(plan);
    const result = await this.installations.commit(owner, id, key);
    this.adapters.host?.onOperationQueued?.(result.operation);
    return result;
  }
  listInstallations(owner: AppStoreOwner, kind?: 'skill' | 'agent') {
    return this.installations.list(owner, kind);
  }
  async usage(owner: AppStoreOwner, id: string, query: unknown) {
    const installation = this.required(await this.installations.get(owner, id));
    const input = appStoreUsageQuerySchema.parse(query);
    if (
      ((input.callAfter !== undefined || input.callLimit !== undefined) && !input.runId) ||
      (input.runId !== undefined && input.after !== undefined)
    )
      throw new AppStoreError('app_store_invalid');
    const result = appStoreUsageSchema.safeParse(
      this.adapters.insights
        ? await this.adapters.insights.usage(installation, input)
        : { available: false, records: [], nextCursor: null }
    );
    if (!result.success) throw new AppStoreError('app_store_unavailable');
    return result.data;
  }
  async uninstallImpact(owner: AppStoreOwner, id: string) {
    const installation = this.required(await this.installations.get(owner, id));
    await this.rejectProductManaged(owner, installation.itemId);
    const result = appStoreUninstallImpactSchema.safeParse(
      this.adapters.insights
        ? await this.adapters.insights.uninstallImpact(installation)
        : {
            installationId: id,
            controlRevision: installation.controlRevision,
            available: false,
            effects: null,
            activeRunIds: [],
            moreActiveRuns: false
          }
    );
    if (
      !result.success ||
      result.data.installationId !== id ||
      result.data.controlRevision !== installation.controlRevision
    )
      throw new AppStoreError('app_store_unavailable');
    return result.data;
  }
  async installation(owner: AppStoreOwner, id: string, maxSkills = 1, allowAgent = false) {
    appStoreSessionSelectionInputSchema.parse({ maxSkills, allowAgent });
    const installation = this.required(await this.installations.get(owner, id));
    const operation = await this.operation(owner, installation.operationId);
    const candidate = operation.planId ? await this.plan(owner, operation.planId) : null;
    const revision = installation.effectiveRevisionId
      ? await this.installations.getRevision(owner, installation.effectiveRevisionId)
      : null;
    const plan = revision ? await this.plan(owner, revision.planId) : null;
    const version = plan ? await this.catalog.getVersion(owner, plan.itemId, plan.versionId) : null;
    const resource = await this.catalog.installedResource(owner, installation.id);
    const effective =
      revision && plan
        ? { revision, plan, version: version ? { id: version.id, label: version.label } : null }
        : null;
    let useInSessionAvailable = false;
    if (this.adapters.host?.sessionSelection) {
      try {
        await this.sessionSelection(owner, id, maxSkills, allowAgent);
        useInSessionAvailable = true;
      } catch {
        // A lost use binding does not hide owner-scoped installation history.
      }
    }
    let feishuCalendarsAvailable = false;
    if (this.adapters.host?.inspectFeishuCalendars) {
      try {
        feishuCalendarsAvailable = await this.adapters.host.inspectFeishuCalendars(owner, id);
      } catch {
        // Provider loss must not hide installation history or saved settings.
      }
    }
    return {
      installation,
      operation,
      candidate,
      effective,
      ...(resource ? { resource } : {}),
      actions: {
        openAvailable: false,
        useInSessionAvailable,
        ...(feishuCalendarsAvailable ? { feishuCalendarsAvailable: true } : {})
      }
    };
  }
  async operation(owner: AppStoreOwner, id: string) {
    return this.required(await this.installations.getOperation(owner, id));
  }
  async retry(owner: AppStoreOwner, id: string) {
    const operation = await this.operation(owner, id);
    if (operation.planId)
      await this.adapters.source?.revalidate(
        owner,
        (await this.plan(owner, operation.planId)).graph
      );
    if (operation.planId) {
      const plan = await this.plan(owner, operation.planId);
      await this.checkSecrets(
        owner,
        operation.action === 'enable' ? this.preparationSettings(plan) : plan.graph
      );
    }
    const queued = await this.installations.retry(owner, id);
    this.adapters.host?.onOperationQueued?.(queued);
    return queued;
  }
  async control(owner: AppStoreOwner, id: string, input: AppStoreControlInput) {
    // Host inspection would make an enclosing read consumer depend on the very
    // installation row this command changes.
    const installation = this.required(await this.installations.get(owner, id));
    await this.rejectProductManaged(owner, installation.itemId);
    const replay = await this.installations.replayControl(owner, id, input);
    if (replay) return replay;
    if (input.action === 'enable') {
      const revision = installation.effectiveRevisionId
        ? await this.installations.getRevision(owner, installation.effectiveRevisionId)
        : null;
      if (revision) {
        const plan = await this.plan(owner, revision.planId);
        await this.adapters.source?.revalidate(owner, plan.graph);
        await this.checkSecrets(owner, this.preparationSettings(plan));
      }
    }
    const result = await this.installations.control(owner, id, input);
    this.adapters.host?.onOperationQueued?.(result.operation);
    return result;
  }
  private async rejectProductManaged(owner: AppStoreOwner, itemId: string) {
    const item = await this.catalog.getItem(owner, itemId);
    if (item?.kind === 'system-app' && (await this.catalog.hasNativeProvenance(owner, itemId)))
      throw new AppStoreError('app_store_product_managed');
  }
  private async requireMutable(owner: AppStoreOwner, id: string) {
    if (await this.catalog.hasNativeProvenance(owner, id))
      throw new AppStoreError('app_store_forbidden');
  }
  private required<T>(value: T | null): T {
    if (value === null) throw new AppStoreError('app_store_not_found');
    return value;
  }
  /** Retained optional usage grants are checked by their consumers. Their loss
   * must not prevent re-enabling unrelated capabilities of the same immutable
   * installation. New plans/updates still validate every supplied reference. */
  private preparationSettings(plan: AppStorePlan) {
    return plan.graph.map((node) => ({
      itemId: node.itemId,
      settings: Object.fromEntries(
        Object.entries(node.settings).filter(([key]) => {
          const field = node.manifest.configuration?.find((entry) => entry.key === key);
          return !(field?.configureAt === 'usage' && !field.required);
        })
      )
    }));
  }
  private async checkSecrets(
    owner: AppStoreOwner,
    nodes: readonly { itemId: string; settings: AppStoreSettings }[]
  ) {
    const uses = nodes.flatMap((node) =>
      Object.entries(node.settings).flatMap(([configurationKey, value]) =>
        typeof value === 'object' && !Array.isArray(value)
          ? [{ itemId: node.itemId, configurationKey, secretRef: value.secretRef }]
          : []
      )
    );
    const refs = [...new Set(uses.map((use) => use.secretRef))];
    if (!refs.length) return;
    if (!this.adapters.secrets) throw new AppStoreError('app_store_unavailable');
    let allowed: boolean;
    try {
      allowed = await this.adapters.secrets.authorize(owner, refs, uses);
    } catch {
      throw new AppStoreError('app_store_unavailable');
    }
    if (!allowed) throw new AppStoreError('app_store_forbidden');
  }
}
