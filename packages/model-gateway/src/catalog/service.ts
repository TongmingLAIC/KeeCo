import { isProviderEndpoint } from '@keeco/contracts/provider-endpoint';
import type { LanguageProtocol } from '@keeco/contracts/language-protocol';
import { applyProviderPatch, applyModelPatch, applyRoutePatch } from './record-patches.js';
import type { ModelSourceChange } from './source-types.js';
import { assetLocalization, type AssetLocalization } from '@keeco/contracts';
import { resolveDefaultModelIdentifier } from '../default-model.js';
// Deep import into the PURE protocol registry (not the adapter barrel): the
// barrel pulls the provider factories and node:timers, which would break the
// Node-free mobile closure that loads this service.
import { matchSetupProvider } from '@keeco/contracts/omniroute/match-setup-provider';
import { lookupProtocol } from '@keeco/model-adapters/providers/catalog';
import { newEntityId } from '@keeco/ids';
import type { ProviderProbePort, DiscoveredModel } from './types.js';
import type { ProviderCredentialResolver, CredentialStatus } from '../credentials.js';
import type { ModelAccessPolicy, ModelPrincipal } from '../resolver-core.js';
import { resolveAuthorizedModel, modelCandidates } from '../resolver-core.js';
import type {
  CatalogActor,
  GrantRecord,
  ModelPreferenceRecord,
  ModelRecord,
  ProtocolCheckRecord,
  ProviderRecord,
  RouteRecord
} from './types.js';
import { CatalogError } from './types.js';
import { modelPricingView } from './pricing-view.js';
import type { ListPage, ModelCatalogStore, RoutePatch } from './port.js';

/** List scoping: platform rows are admin-managed, own rows are the self/MaaS scope. */
export type CatalogScope = 'platform' | 'own';

export interface ProviderInput {
  readonly providerKey: string;
  readonly name: string;
  readonly alias?: string;
  readonly baseUrl: string;
  /** Write-only: sealed before it reaches the store. */
  readonly apiKey: string | null;
  readonly rpmLimit?: number | null;
  readonly tpmLimit?: number | null;
  /** P12/B04: daily spend ceiling in micro-units; null = no cap. */
  readonly spendLimitMicros?: number | null;
  readonly status?: 'active' | 'disabled';
}

export interface ProviderUpdateInput {
  readonly name?: string;
  readonly alias?: string;
  readonly baseUrl?: string;
  /** Write-only: sealed when present; absence never touches the stored credential. */
  readonly apiKey?: string | null;
  readonly rpmLimit?: number | null;
  readonly tpmLimit?: number | null;
  readonly spendLimitMicros?: number | null;
  readonly status?: 'active' | 'disabled';
}

export interface ModelInput extends AssetLocalization {
  readonly providerId: string;
  readonly modelId: string;
  readonly legacyModelIds?: readonly string[];
  readonly upstreamModelId: string;
  readonly upstreamModelName?: string | null;
  readonly baseModelName?: string | null;
  readonly modelVendor?: string | null;
  readonly modelTypes?: readonly string[];
  readonly modelFeatures?: readonly string[];
  readonly protocolCapabilities?: unknown;
  readonly webSearchEnabled?: boolean;
  readonly contextLength?: number | null;
  readonly maxOutputTokens?: number | null;
  readonly modelSource?: string | null;
  readonly pricing?: Record<string, unknown> | null;
  readonly status?: 'enabled' | 'disabled';
  /** Protocol used for the auto-managed catalog_default route. */
  readonly protocol?: RouteRecord['protocol'];
}

export interface GrantInput {
  readonly modelCatalogId: string;
  readonly scope: 'tenant' | 'team' | 'user';
  readonly subjectId: string;
}

/**
 * Model update input: store patch fields plus the default-route protocol,
 * which is not a models column — it lands on the auto-managed route.
 */
export interface ModelUpdateInput extends AssetLocalization {
  readonly providerId?: string;
  readonly modelId?: string;
  readonly legacyModelIds?: readonly string[];
  readonly upstreamModelId?: string;
  readonly upstreamModelName?: string | null;
  readonly baseModelName?: string | null;
  readonly modelVendor?: string | null;
  readonly modelTypes?: readonly string[];
  readonly modelFeatures?: readonly string[];
  readonly protocolCapabilities?: unknown;
  readonly webSearchEnabled?: boolean;
  readonly contextLength?: number | null;
  readonly maxOutputTokens?: number | null;
  readonly modelSource?: string | null;
  readonly pricing?: Record<string, unknown> | null;
  readonly status?: 'enabled' | 'disabled';
  readonly protocol?: RouteRecord['protocol'];
}

/** JSON-facing provider view: the sealed credential never appears. */
export interface ProviderView {
  readonly modelOrigin?: import('@keeco/contracts').ModelOrigin | undefined;
  readonly id: string;
  readonly providerKey: string;
  readonly name: string;
  readonly alias?: string;
  readonly baseUrl: string;
  readonly rpmLimit: number | null;
  readonly tpmLimit: number | null;
  readonly spendLimitMicros: number | null;
  readonly status: string;
  readonly ownerUserId: string | null;
  readonly hasCredential: boolean;
  readonly credentialStatus: CredentialStatus;
  readonly apiKeyPreview: string | null;
  readonly createdAt: string;
  readonly updatedAt: string;
}

export interface ModelView extends AssetLocalization {
  readonly catalogProviderId?: string;
  readonly providerName?: string;
  readonly modelAccessSource?: import('@keeco/contracts').ModelAccessSource | undefined;
  readonly modelOrigin?: import('@keeco/contracts').ModelOrigin | undefined;
  readonly tenantId: string;
  readonly enterpriseProvided?: boolean;
  /** Configured gateway protocols; no route or credential details are exposed. */
  readonly nativeProtocols?: readonly string[];
  readonly id: string;
  readonly providerId: string;
  readonly ownerUserId: string | null;
  readonly modelId: string;
  readonly legacyModelIds: readonly string[];
  readonly upstreamModelId: string;
  readonly upstreamModelName: string | null;
  readonly baseModelName: string | null;
  readonly modelVendor: string | null;
  readonly modelTypes: readonly string[];
  readonly modelFeatures: readonly string[];
  readonly protocolCapabilities: unknown;
  readonly webSearchEnabled: boolean;
  readonly contextLength: number | null;
  readonly maxOutputTokens: number | null;
  readonly modelSource: string | null;
  readonly pricing: Record<string, unknown> | null;
  readonly status: string;
  readonly createdAt: string;
  readonly updatedAt: string;
}

export interface RouteView {
  readonly id: string;
  readonly modelCatalogId: string;
  readonly providerId: string;
  readonly upstreamModelId: string;
  readonly priority: number;
  readonly weight: number;
  readonly complianceTags: readonly string[];
  readonly protocol: string;
  readonly status: string;
  readonly routeKind: string;
  readonly createdAt: string;
  readonly updatedAt: string;
}

export interface GrantView {
  readonly tenantId: string;
  readonly id: string;
  readonly modelCatalogId: string;
  readonly scope: string;
  readonly subjectId: string;
  readonly status: string;
  readonly createdAt: string;
}

/**
 * Catalog application service: CRUD with actor scoping, credential masking,
 * discovery/protocol probes, grants and runtime preferences. Authorization is
 * scope-driven: the operation chooses own or shared rows; admin capability
 * authorizes shared management and never chooses ownership. Nothing here
 * trusts client-supplied tenant or owner ids.
 */
export class ModelCatalogService {
  constructor(
    private readonly store: ModelCatalogStore,
    private readonly credentials: ProviderCredentialResolver,
    // Structural port: the Node ProviderProbe class conforms; a portable
    // host supplies its own object with the same two operations.
    private readonly probe: ProviderProbePort,
    private readonly policy: ModelAccessPolicy,
    /** B04: fired after provider rows change so governed LLM routes refresh. */
    private readonly onProvidersChanged?: () => void
  ) {}

  private async authored(
    actor: CatalogActor,
    changes: readonly ModelSourceChange[]
  ): Promise<boolean> {
    if (!actor.sourceAuthor) return false;
    if (!this.store.commitAuthoredDescriptorChange)
      throw new CatalogError('modelhub_unavailable', 503, 'Model source authority unavailable');
    await this.store.commitAuthoredDescriptorChange(actor.sourceAuthor, changes);
    return true;
  }

  // ---- providers ----

  async createProvider(actor: CatalogActor, input: ProviderInput): Promise<ProviderView> {
    if (input.providerKey.length === 0 || !isProviderEndpoint(input.baseUrl))
      throw new CatalogError(
        'modelhub_invalid_request',
        400,
        'A provider key and an HTTP(S) or WSS endpoint without credentials, query or fragment are required'
      );
    const ownerUserId = scopeOwner(actor, requiredScope(actor));
    const id = newEntityId();
    const alias = input.alias?.trim();
    const record: ProviderRecord = {
      createdAt: new Date(),
      updatedAt: new Date(),
      id,
      tenantId: actor.tenantId,
      providerKey: input.providerKey,
      name: input.name,
      ...(alias && alias !== input.name ? { alias } : {}),
      baseUrl: input.baseUrl,
      credentialRef: input.apiKey
        ? this.credentials.seal(input.apiKey, {
            id,
            tenantId: actor.tenantId,
            baseUrl: input.baseUrl
          })
        : '',
      rpmLimit: input.rpmLimit ?? null,
      tpmLimit: input.tpmLimit ?? null,
      spendLimitMicros: input.spendLimitMicros ?? null,
      status: input.status ?? 'active',
      ownerUserId
    };
    const created = (await this.authored(actor, [
      { kind: 'provider', before: null, after: record }
    ]))
      ? { outcome: 'created' as const, provider: record }
      : await this.store.createProvider(record);
    if (created.outcome === 'conflict')
      throw new CatalogError(
        'modelhub_conflict',
        409,
        `provider ${input.providerKey} already exists in this scope`
      );
    this.onProvidersChanged?.();
    return this.providerView(created.provider);
  }

  async listProviders(
    actor: CatalogActor,
    scope: CatalogScope,
    page?: ListPage
  ): Promise<ProviderView[]> {
    const rows = await this.store.listProviders(actor.tenantId, {
      ownerUserId: scopeOwner(actor, scope),
      ...(page !== undefined ? { page } : {})
    });
    return rows.map((row) => this.providerView(row));
  }

  async getProvider(actor: CatalogActor, id: string): Promise<ProviderView> {
    const row = await this.store.getProvider(actor.tenantId, id);
    if (!row) throw new CatalogError('modelhub_not_found', 404, `provider ${id} not found`);
    if (!this.maySee(actor, row.ownerUserId))
      throw new CatalogError('modelhub_not_found', 404, `provider ${id} not found`);
    return this.providerView(row);
  }

  async updateProvider(
    actor: CatalogActor,
    id: string,
    input: ProviderUpdateInput
  ): Promise<ProviderView> {
    const prior = await this.mustSeeProvider(actor, id);
    const baseUrl = input.baseUrl ?? prior.baseUrl;
    if (input.baseUrl !== undefined && !isProviderEndpoint(baseUrl)) {
      throw new CatalogError(
        'modelhub_invalid_request',
        400,
        'Enter an endpoint without embedded credentials, query or fragment'
      );
    }
    if (
      prior.credentialRef &&
      baseUrl !== prior.baseUrl &&
      (!isProviderEndpoint(prior.baseUrl) ||
        new URL(prior.baseUrl).origin !== new URL(baseUrl).origin) &&
      !input.apiKey?.trim()
    ) {
      throw new CatalogError(
        'modelhub_invalid_request',
        400,
        'Changing the connection origin requires a new API Key'
      );
    }
    const alias = input.alias?.trim();
    const patch = {
      ...(input.apiKey?.trim() || input.baseUrl !== undefined
        ? { expectedConnection: { credentialRef: prior.credentialRef, baseUrl: prior.baseUrl } }
        : {}),
      ...(input.name !== undefined ? { name: input.name } : {}),
      ...(alias !== undefined
        ? { alias: alias && alias !== (input.name ?? prior.name) ? alias : null }
        : {}),
      ...(input.baseUrl !== undefined ? { baseUrl: input.baseUrl } : {}),
      ...(input.rpmLimit !== undefined ? { rpmLimit: input.rpmLimit } : {}),
      ...(input.tpmLimit !== undefined ? { tpmLimit: input.tpmLimit } : {}),
      ...(input.spendLimitMicros !== undefined ? { spendLimitMicros: input.spendLimitMicros } : {}),
      ...(input.status !== undefined ? { status: input.status } : {}),
      // apiKey is write-only: present → re-seal; absent → leave the stored one.
      ...(input.apiKey?.trim()
        ? {
            credentialRef: this.credentials.seal(input.apiKey, {
              id,
              tenantId: actor.tenantId,
              baseUrl
            })
          }
        : {})
    };
    const next = actor.sourceAuthor
      ? { ...applyProviderPatch(prior, patch), updatedAt: new Date() }
      : null;
    const updated =
      next && (await this.authored(actor, [{ kind: 'provider', before: prior, after: next }]))
        ? next
        : await this.store.updateProvider(
            actor.tenantId,
            id,
            patch,
            scopeOwner(actor, requiredScope(actor))
          );
    if (!updated) throw new CatalogError('modelhub_not_found', 404, `provider ${id} not found`);
    // An update can rotate the sealed credential or move the base URL; governed
    // routes must be told before the caller sees the new view, otherwise a
    // rotated key keeps authenticating through the stale route snapshot.
    this.onProvidersChanged?.();
    return this.providerView(updated);
  }

  async deleteProvider(actor: CatalogActor, id: string): Promise<void> {
    const prior = actor.sourceAuthor ? await this.mustSeeProvider(actor, id) : null;
    const outcome =
      prior && (await this.authored(actor, [{ kind: 'provider', before: prior, after: null }]))
        ? 'deleted'
        : await this.store.deleteProvider(
            actor.tenantId,
            id,
            scopeOwner(actor, requiredScope(actor))
          );
    if (outcome === 'missing')
      throw new CatalogError('modelhub_not_found', 404, `provider ${id} not found`);
    this.onProvidersChanged?.();
  }

  async discoverModels(
    actor: CatalogActor,
    providerId: string,
    protocol?: LanguageProtocol
  ): Promise<DiscoveredModel[]> {
    const provider = await this.mustSeeProvider(actor, providerId);
    return this.probe.discoverModels(provider, protocol);
  }

  async checkProtocol(
    actor: CatalogActor,
    providerId: string,
    protocol: string,
    upstreamModelId?: string
  ): Promise<ProtocolCheckRecord> {
    const provider = await this.mustSeeProvider(actor, providerId);
    return this.probe.checkProtocol(actor, provider, protocol, upstreamModelId);
  }

  async listProtocolChecks(
    actor: CatalogActor,
    providerId: string,
    limit = 20
  ): Promise<ProtocolCheckRecord[]> {
    await this.mustSeeProvider(actor, providerId);
    return this.store.listProtocolChecks(actor.tenantId, providerId, limit);
  }

  // ---- models ----

  async createModel(actor: CatalogActor, input: ModelInput): Promise<ModelView> {
    if (input.modelId.length === 0 || input.upstreamModelId.length === 0)
      throw new CatalogError(
        'modelhub_invalid_request',
        400,
        'modelId and upstreamModelId are required'
      );
    const ownerUserId = scopeOwner(actor, requiredScope(actor));
    const provider = await this.store.getProvider(actor.tenantId, input.providerId);
    if (!provider || !this.maySee(actor, provider.ownerUserId))
      throw new CatalogError(
        'modelhub_not_found',
        404,
        `provider ${input.providerId} not found in this scope`
      );
    const record: ModelRecord = {
      createdAt: new Date(),
      updatedAt: new Date(),
      id: newEntityId(),
      tenantId: actor.tenantId,
      providerId: input.providerId,
      ownerUserId,
      modelId: input.modelId,
      legacyModelIds: input.legacyModelIds ?? [],
      upstreamModelId: input.upstreamModelId,
      upstreamModelName: input.upstreamModelName ?? null,
      baseModelName: input.baseModelName ?? null,
      ...assetLocalization(input),
      modelVendor: input.modelVendor ?? null,
      modelTypes: input.modelTypes ?? [],
      modelFeatures: input.modelFeatures ?? [],
      protocolCapabilities: input.protocolCapabilities ?? null,
      webSearchEnabled: input.webSearchEnabled ?? false,
      contextLength: input.contextLength ?? null,
      maxOutputTokens: input.maxOutputTokens ?? null,
      modelSource: input.modelSource ?? null,
      pricing: input.pricing ?? null,
      status: input.status ?? 'enabled'
    };
    const defaultRoute: RouteRecord = {
      id: newEntityId(),
      tenantId: actor.tenantId,
      modelCatalogId: record.id,
      providerId: record.providerId,
      upstreamModelId: record.upstreamModelId,
      priority: 100,
      weight: 100,
      complianceTags: [],
      protocolCapabilities: null,
      protocol: input.protocol ?? 'openai.chat',
      status: 'enabled',
      routeKind: 'catalog_default',
      createdAt: new Date(),
      updatedAt: new Date()
    };
    const authored = await this.authored(actor, [
      { kind: 'model', before: null, after: record },
      { kind: 'route', before: null, after: defaultRoute }
    ]);
    const created = authored
      ? { outcome: 'created' as const, model: record }
      : await this.store.createModel(record);
    if (created.outcome === 'conflict')
      throw new CatalogError(
        'modelhub_conflict',
        409,
        `model ${input.modelId} already exists in this scope`
      );
    if (!authored)
      await this.store.syncDefaultRoute({
        tenantId: actor.tenantId,
        modelCatalogId: created.model.id,
        providerId: input.providerId,
        upstreamModelId: input.upstreamModelId,
        priority: 100,
        weight: 100,
        complianceTags: [],
        protocolCapabilities: null,
        protocol: input.protocol ?? 'openai.chat',
        status: 'enabled'
      });
    return this.modelView(created.model);
  }

  async listModels(
    actor: CatalogActor,
    scope: CatalogScope,
    options: { providerId?: string; status?: string; page?: ListPage } = {}
  ): Promise<ModelView[]> {
    const rows = await this.store.listModels(actor.tenantId, {
      ownerUserId: scopeOwner(actor, scope),
      ...(options.providerId !== undefined ? { providerId: options.providerId } : {}),
      ...(options.status !== undefined ? { status: options.status } : {}),
      ...(options.page !== undefined ? { page: options.page } : {})
    });
    return Promise.all(
      rows.map(async (row) => ({
        ...this.modelView(row),
        nativeProtocols: [
          ...new Set(
            (await this.store.listRoutes(row.tenantId, row.id))
              .filter((route) => route.status === 'enabled')
              .map((route) => route.protocol)
          )
        ]
      }))
    );
  }

  async getModel(actor: CatalogActor, id: string): Promise<ModelView> {
    const row = await this.mustSeeModel(actor, id);
    return this.modelView(row);
  }

  /** Reading a usable model never grants management access to its credentials. */
  async getAvailableModel(actor: CatalogActor, id: string): Promise<ModelView> {
    const userId = requireUserId(actor);
    const row = (
      await modelCandidates(
        this.store,
        this.policy,
        {
          tenantId: actor.tenantId,
          userId,
          ...(actor.accountAuthentication
            ? { accountAuthentication: actor.accountAuthentication }
            : {})
        },
        id,
        true
      )
    )[0];
    if (
      !row ||
      !(await this.policy.canUse(
        {
          tenantId: actor.tenantId,
          userId,
          ...(actor.accountAuthentication
            ? { accountAuthentication: actor.accountAuthentication }
            : {})
        },
        row
      ))
    ) {
      throw new CatalogError('modelhub_not_found', 404, `model ${id} not found`);
    }
    return this.modelView(row);
  }

  /** Separate configured routes, model declarations, and implemented gateway transport. */
  async operationCapabilities(actor: CatalogActor, id: string) {
    const model = await this.getAvailableModel(actor, id);
    const record = (
      await modelCandidates(
        this.store,
        this.policy,
        {
          tenantId: actor.tenantId,
          userId: requireUserId(actor),
          ...(actor.accountAuthentication
            ? { accountAuthentication: actor.accountAuthentication }
            : {})
        },
        id,
        true
      )
    )[0];
    if (!record) throw new CatalogError('modelhub_not_found', 404, 'Model not found');
    const declared =
      model.protocolCapabilities && typeof model.protocolCapabilities === 'object'
        ? (model.protocolCapabilities as Record<string, unknown>)
        : {};
    const operations = [];
    for (const route of await this.store.listRoutes(record.tenantId, id)) {
      const descriptor = lookupProtocol(route.protocol);
      const provider = await this.store.getProvider(record.tenantId, route.providerId);
      const configured =
        model.status === 'enabled' &&
        route.status === 'enabled' &&
        provider?.status === 'active' &&
        Boolean(provider.credentialRef);
      operations.push({
        protocol: route.protocol,
        configured,
        modelDeclaration: declared[route.protocol] ?? null,
        modelVerification: 'not-probed' as const,
        gateway: descriptor
          ? {
              native: true,
              internalLanguage: descriptor.modelClient,
              operations: descriptor.operations.map((operation) => ({
                name: operation.name,
                billable: operation.billable
              })),
              requestEncoding: descriptor.encoding,
              responseEncoding: descriptor.response,
              inputModalities: descriptor.modalities,
              websocket: false,
              providerFileLifecycle: false
            }
          : null
      });
    }
    return { modelId: model.id, operations };
  }

  /**
   * Self-facing view filter: 'authoring' shows the user's own models;
   * 'execution' shows every enabled model this user is authorized to run
   * (platform models plus own/granted private ones). 'full' is both.
   */
  async listModelsForUser(
    actor: CatalogActor,
    view: 'full' | 'authoring' | 'execution',
    operation: 'language' | 'embedding' | 'all' = 'language'
  ): Promise<ModelView[]> {
    const userId = requireUserId(actor);
    const principal: ModelPrincipal = {
      tenantId: actor.tenantId,
      userId,
      ...(actor.accountAuthentication ? { accountAuthentication: actor.accountAuthentication } : {})
    };
    const subjects = (await this.policy.subjects?.(principal)) ?? [principal];
    const tenants = [...new Set(subjects.map((subject) => subject.tenantId))];
    const rows = (
      await Promise.all(tenants.map((tenantId) => this.store.listModels(tenantId, {})))
    ).flat();
    const keep = async (row: ModelRecord): Promise<boolean> => {
      if (view === 'authoring')
        return subjects.some(
          (subject) => subject.tenantId === row.tenantId && subject.userId === row.ownerUserId
        );
      if (view === 'full') return this.policy.canUse(principal, row);
      if (row.status !== 'enabled') return false;
      if (operation !== 'all') {
        const routes = await this.store.listRoutes(row.tenantId, row.id);
        if (
          !routes.some(
            (route) =>
              route.status === 'enabled' &&
              (operation === 'embedding'
                ? route.protocol === 'openai.embeddings'
                : lookupProtocol(route.protocol)?.modelClient)
          )
        )
          return false;
      }
      return this.policy.canUse(principal, row);
    };
    const visible: ModelView[] = [];
    const providerViews = new Map<string, { providerName?: string; catalogProviderId?: string }>();
    for (const row of rows) {
      if (await keep(row)) {
        const routes = await this.store.listRoutes(row.tenantId, row.id);
        const nativeProtocols = [
          ...new Set(
            routes
              .filter((route) => route.status === 'enabled' && lookupProtocol(route.protocol))
              .map((route) => route.protocol)
          )
        ];
        const enterpriseProvided = (await this.policy.isEnterpriseResource?.(row)) === true;
        const providerKey = JSON.stringify([row.tenantId, row.providerId]);
        if (!providerViews.has(providerKey)) {
          const provider = await this.store.getProvider(row.tenantId, row.providerId);
          const preset = matchSetupProvider(provider?.baseUrl);
          providerViews.set(providerKey, {
            ...(provider ? { providerName: provider.name } : {}),
            ...(preset ? { catalogProviderId: preset.id } : {})
          });
        }
        visible.push({
          ...this.modelView(row),
          ...providerViews.get(providerKey),
          enterpriseProvided,
          modelAccessSource: enterpriseProvided
            ? 'enterprise'
            : subjects.some(
                  (subject) =>
                    subject.tenantId === row.tenantId && subject.userId === row.ownerUserId
                )
              ? 'self-connected'
              : 'account-authorized',
          modelOrigin: enterpriseProvided ? 'cloud-enterprise' : this.policy.personalModelOrigin,
          nativeProtocols
        });
      }
    }
    return visible;
  }

  async updateModel(actor: CatalogActor, id: string, input: ModelUpdateInput): Promise<ModelView> {
    const prior = await this.mustSeeModel(actor, id);
    if (input.providerId !== undefined) await this.mustSeeProvider(actor, input.providerId);
    const { protocol, ...patch } = input;
    if (actor.sourceAuthor) {
      const next = { ...applyModelPatch(prior, patch), updatedAt: new Date() };
      const changes: ModelSourceChange[] = [{ kind: 'model', before: prior, after: next }];
      if (
        patch.providerId !== undefined ||
        patch.upstreamModelId !== undefined ||
        protocol !== undefined
      ) {
        const before =
          (await this.store.listRoutes(actor.tenantId, id)).find(
            (r) => r.routeKind === 'catalog_default'
          ) ?? null;
        const after: RouteRecord = {
          id: before?.id ?? newEntityId(),
          tenantId: actor.tenantId,
          modelCatalogId: id,
          providerId: next.providerId,
          upstreamModelId: next.upstreamModelId,
          priority: before?.priority ?? 100,
          weight: before?.weight ?? 100,
          complianceTags: before?.complianceTags ?? [],
          protocolCapabilities: before?.protocolCapabilities ?? null,
          protocol: protocol ?? before?.protocol ?? 'openai.chat',
          status: before?.status ?? 'enabled',
          routeKind: 'catalog_default',
          createdAt: before?.createdAt ?? new Date(),
          updatedAt: new Date()
        };
        changes.push({ kind: 'route', before, after });
      }
      await this.authored(actor, changes);
      return this.modelView(next);
    }
    const updated = await this.store.updateModel(
      actor.tenantId,
      id,
      patch,
      scopeOwner(actor, requiredScope(actor))
    );
    if (!updated) throw new CatalogError('modelhub_not_found', 404, `model ${id} not found`);
    // Provider/upstream/protocol edits flow into the auto-managed
    // catalog_default route; priority/weight/compliance settings survive.
    if (
      patch.providerId !== undefined ||
      patch.upstreamModelId !== undefined ||
      protocol !== undefined
    ) {
      const existing = (await this.store.listRoutes(actor.tenantId, updated.id)).find(
        (route) => route.routeKind === 'catalog_default'
      );
      await this.store.syncDefaultRoute({
        tenantId: actor.tenantId,
        modelCatalogId: updated.id,
        providerId: updated.providerId,
        upstreamModelId: updated.upstreamModelId,
        priority: existing?.priority ?? 100,
        weight: existing?.weight ?? 100,
        complianceTags: existing?.complianceTags ?? [],
        protocolCapabilities: existing?.protocolCapabilities ?? null,
        protocol: protocol ?? existing?.protocol ?? 'openai.chat',
        status: existing?.status ?? 'enabled'
      });
    }
    return this.modelView(updated);
  }

  async deleteModel(actor: CatalogActor, id: string): Promise<void> {
    const prior = actor.sourceAuthor ? await this.mustSeeModel(actor, id) : null;
    const outcome =
      prior && (await this.authored(actor, [{ kind: 'model', before: prior, after: null }]))
        ? 'deleted'
        : await this.store.deleteModel(actor.tenantId, id, scopeOwner(actor, requiredScope(actor)));
    if (outcome === 'missing')
      throw new CatalogError('modelhub_not_found', 404, `model ${id} not found`);
  }

  // ---- routes ----

  async listRoutes(actor: CatalogActor, modelId: string): Promise<RouteView[]> {
    const model = await this.mustSeeModel(actor, modelId);
    const rows = await this.store.listRoutes(actor.tenantId, model.id);
    return rows.map(routeView);
  }

  async createManualRoute(
    actor: CatalogActor,
    input: {
      modelCatalogId: string;
      providerId: string;
      upstreamModelId: string;
      priority?: number;
      weight?: number;
      complianceTags?: readonly string[];
      protocol?: RouteRecord['protocol'];
      status?: 'enabled' | 'disabled';
    }
  ): Promise<RouteView> {
    const model = await this.mustSeeModel(actor, input.modelCatalogId);
    await this.mustSeeProvider(actor, input.providerId);
    const record: RouteRecord = {
      id: newEntityId(),
      routeKind: 'manual',
      createdAt: new Date(),
      updatedAt: new Date(),
      tenantId: actor.tenantId,
      modelCatalogId: model.id,
      providerId: input.providerId,
      upstreamModelId: input.upstreamModelId,
      priority: input.priority ?? 50,
      weight: input.weight ?? 100,
      complianceTags: input.complianceTags ?? [],
      protocolCapabilities: null,
      protocol: input.protocol ?? 'openai.chat',
      status: input.status ?? 'enabled'
    };
    const created = (await this.authored(actor, [{ kind: 'route', before: null, after: record }]))
      ? { outcome: 'created' as const, route: record }
      : await this.store.createManualRoute(record);
    if (created.outcome === 'not-found')
      throw new CatalogError(
        'modelhub_not_found',
        404,
        `model ${input.modelCatalogId} not found in this scope`
      );
    return routeView(created.route);
  }

  async updateRoute(actor: CatalogActor, routeId: string, patch: RoutePatch): Promise<RouteView> {
    await this.mustManageRoute(actor, routeId);
    if (patch.providerId !== undefined) await this.mustSeeProvider(actor, patch.providerId);
    const prior = actor.sourceAuthor ? await this.store.getRoute(actor.tenantId, routeId) : null;
    const next = prior ? { ...applyRoutePatch(prior, patch), updatedAt: new Date() } : null;
    const updated =
      next && (await this.authored(actor, [{ kind: 'route', before: prior, after: next }]))
        ? next
        : await this.store.updateRoute(actor.tenantId, routeId, patch);
    if (!updated) throw new CatalogError('modelhub_not_found', 404, `route ${routeId} not found`);
    return routeView(updated);
  }

  async deleteRoute(actor: CatalogActor, routeId: string): Promise<void> {
    await this.mustManageRoute(actor, routeId);
    const prior = actor.sourceAuthor ? await this.store.getRoute(actor.tenantId, routeId) : null;
    const outcome =
      prior && (await this.authored(actor, [{ kind: 'route', before: prior, after: null }]))
        ? 'deleted'
        : await this.store.deleteRoute(actor.tenantId, routeId);
    if (outcome === 'missing')
      throw new CatalogError('modelhub_not_found', 404, `route ${routeId} not found`);
  }

  // ---- grants (tenant admin only) ----

  async createGrant(actor: CatalogActor, input: GrantInput): Promise<GrantView> {
    requireAdmin(actor);
    if (input.scope === 'tenant' && input.subjectId !== actor.tenantId)
      throw new CatalogError(
        'modelhub_invalid_request',
        400,
        'Tenant grant subject must match the actor tenant'
      );
    const model = await this.store.getModel(actor.tenantId, input.modelCatalogId);
    if (!model)
      throw new CatalogError('modelhub_not_found', 404, `model ${input.modelCatalogId} not found`);
    const created = await this.store.createGrant({
      id: newEntityId(),
      tenantId: actor.tenantId,
      modelCatalogId: input.modelCatalogId,
      scope: input.scope,
      subjectId: input.subjectId,
      status: 'active'
    });
    if (created.outcome === 'conflict')
      throw new CatalogError('modelhub_conflict', 409, 'grant already exists');
    return grantView(created.grant);
  }

  async listGrants(actor: CatalogActor): Promise<GrantView[]> {
    requireAdmin(actor);
    const rows = await this.store.listGrants(actor.tenantId);
    return rows.map(grantView);
  }

  async deleteGrant(actor: CatalogActor, id: string): Promise<void> {
    requireAdmin(actor);
    const outcome = await this.store.deleteGrant(actor.tenantId, id);
    if (outcome === 'missing')
      throw new CatalogError('modelhub_not_found', 404, `grant ${id} not found`);
  }

  // ---- runtime preferences ----

  async catalogDefaultView(actor: CatalogActor) {
    requireAdmin(actor);
    return { modelCatalogId: await this.store.getCatalogDefault(actor.tenantId) };
  }

  async setCatalogDefault(actor: CatalogActor, modelCatalogId: string) {
    requireAdmin(actor);
    const model = await this.store.getModel(actor.tenantId, modelCatalogId);
    if (!model || model.ownerUserId !== null || model.status !== 'enabled')
      throw new CatalogError(
        'modelhub_invalid_request',
        400,
        'Default must be an enabled shared catalog model'
      );
    await resolveAuthorizedModel(
      this.store,
      this.policy,
      {
        tenantId: actor.tenantId,
        userId: requireUserId(actor),
        ...(actor.accountAuthentication
          ? { accountAuthentication: actor.accountAuthentication }
          : {})
      },
      model.id
    );
    await this.store.setCatalogDefault(actor.tenantId, model.id, requireUserId(actor));
    return this.catalogDefaultView(actor);
  }

  async savePreference(
    actor: CatalogActor,
    input: {
      modelScope: 'tenant' | 'personal';
      defaultModelId: string;
      defaultModelName?: string | null;
    }
  ): Promise<ModelPreferenceRecord> {
    const userId = requireUserId(actor);
    // The preferred model must actually resolve for this user — no dead defaults.
    const principal: ModelPrincipal = {
      tenantId: actor.tenantId,
      userId,
      ...(actor.accountAuthentication ? { accountAuthentication: actor.accountAuthentication } : {})
    };
    const resolved =
      input.defaultModelId === 'auto'
        ? null
        : await resolveAuthorizedModel(this.store, this.policy, principal, input.defaultModelId);
    return this.store.savePreference({
      tenantId: actor.tenantId,
      userId,
      modelScope: 'personal',
      defaultModelId: input.defaultModelId,
      defaultModelName: resolved ? (resolved.model.name ?? resolved.model.modelId) : null
    });
  }

  async getPreference(
    actor: CatalogActor,
    modelScope: 'tenant' | 'personal'
  ): Promise<ModelPreferenceRecord | null> {
    return this.store.getPreference(actor.tenantId, requireUserId(actor), modelScope);
  }

  async defaultPreferenceView(actor: CatalogActor): Promise<{
    modelAccessSource?: import('@keeco/contracts').ModelAccessSource | undefined;
    modelOrigin?: import('@keeco/contracts').ModelOrigin | undefined;
    defaultModelId: string;
    effectiveModelId: string | null;
    displayName: string | null;
    i18n?: import('@keeco/contracts').AssetI18n | undefined;
    available: boolean;
  }> {
    const userId = requireUserId(actor);
    const principal = {
      tenantId: actor.tenantId,
      userId,
      ...(actor.accountAuthentication ? { accountAuthentication: actor.accountAuthentication } : {})
    };
    const saved = await this.store.getPreference(actor.tenantId, userId, 'personal');
    const defaultModelId = saved?.defaultModelId ?? 'auto';
    const identifier = await resolveDefaultModelIdentifier(this.store, this.policy, principal);
    if (!identifier)
      return { defaultModelId, effectiveModelId: null, displayName: null, available: false };
    try {
      const resolved = await resolveAuthorizedModel(this.store, this.policy, principal, identifier);
      const enterprise = (await this.policy.isEnterpriseResource?.(resolved.model)) === true;
      const subjects = (await this.policy.subjects?.(principal)) ?? [principal];
      return {
        defaultModelId,
        modelAccessSource: enterprise
          ? 'enterprise'
          : subjects.some(
                (subject) =>
                  subject.tenantId === resolved.model.tenantId &&
                  subject.userId === resolved.model.ownerUserId
              )
            ? 'self-connected'
            : 'account-authorized',
        effectiveModelId: identifier,
        displayName: resolved.model.name ?? resolved.model.modelId,
        modelOrigin: enterprise ? 'cloud-enterprise' : this.policy.personalModelOrigin,
        i18n: resolved.model.i18n,
        available: true
      };
    } catch (error) {
      if (!(error instanceof CatalogError)) throw error;
      return {
        defaultModelId,
        effectiveModelId: identifier,
        displayName: saved?.defaultModelName ?? null,
        available: false
      };
    }
  }

  // ---- view helpers ----

  providerView(provider: ProviderRecord): ProviderView {
    const described = this.credentials.describe(provider);
    return {
      ...(this.policy.personalModelOrigin === 'local-personal' || provider.ownerUserId !== null
        ? { modelOrigin: this.policy.personalModelOrigin }
        : {}),
      id: provider.id,
      providerKey: provider.providerKey,
      name: provider.name,
      ...(provider.alias ? { alias: provider.alias } : {}),
      baseUrl: provider.baseUrl,
      rpmLimit: provider.rpmLimit,
      tpmLimit: provider.tpmLimit,
      spendLimitMicros: provider.spendLimitMicros,
      status: provider.status,
      ownerUserId: provider.ownerUserId,
      hasCredential: described.hasCredential,
      credentialStatus: described.credentialStatus,
      apiKeyPreview: described.apiKeyPreview,
      createdAt: provider.createdAt.toISOString(),
      updatedAt: provider.updatedAt.toISOString()
    };
  }

  modelView(model: ModelRecord): ModelView {
    return {
      ...(this.policy.personalModelOrigin === 'local-personal' || model.ownerUserId !== null
        ? { modelOrigin: this.policy.personalModelOrigin }
        : {}),
      id: model.id,
      tenantId: model.tenantId,
      providerId: model.providerId,
      ownerUserId: model.ownerUserId,
      modelId: model.modelId,
      legacyModelIds: [...model.legacyModelIds],
      upstreamModelId: model.upstreamModelId,
      upstreamModelName: model.upstreamModelName,
      baseModelName: model.baseModelName,
      ...assetLocalization(model),
      modelVendor: model.modelVendor,
      modelTypes: [...model.modelTypes],
      modelFeatures: [...model.modelFeatures],
      protocolCapabilities: model.protocolCapabilities,
      webSearchEnabled: model.webSearchEnabled,
      contextLength: model.contextLength,
      maxOutputTokens: model.maxOutputTokens,
      modelSource: model.modelSource,
      pricing: model.pricing,
      ...modelPricingView(model.pricing),
      status: model.status,
      createdAt: model.createdAt.toISOString(),
      updatedAt: model.updatedAt.toISOString()
    };
  }

  private maySee(actor: CatalogActor, ownerUserId: string | null): boolean {
    return ownerUserId === scopeOwner(actor, requiredScope(actor));
  }

  private async mustSeeProvider(actor: CatalogActor, id: string): Promise<ProviderRecord> {
    const row = await this.store.getProvider(actor.tenantId, id);
    if (!row || !this.maySee(actor, row.ownerUserId))
      throw new CatalogError('modelhub_not_found', 404, `provider ${id} not found`);
    return row;
  }

  private async mustSeeModel(actor: CatalogActor, id: string): Promise<ModelRecord> {
    const row = await this.store.getModel(actor.tenantId, id);
    if (!row || !this.maySee(actor, row.ownerUserId))
      throw new CatalogError('modelhub_not_found', 404, `model ${id} not found`);
    return row;
  }

  private async mustManageRoute(actor: CatalogActor, id: string): Promise<void> {
    const route = await this.store.getRoute(actor.tenantId, id);
    if (!route) throw new CatalogError('modelhub_not_found', 404, `route ${id} not found`);
    await this.mustSeeModel(actor, route.modelCatalogId);
  }
}

function requireAdmin(actor: CatalogActor): void {
  if (!actor.admin)
    throw new CatalogError('modelhub_unauthorized', 403, 'tenant admin scope required');
}

function requireUserId(actor: CatalogActor): string {
  if (actor.userId === null)
    throw new CatalogError('modelhub_unauthorized', 401, 'authenticated user required');
  return actor.userId;
}

/** Management permission cannot silently change an operation's ownership. */
function requiredScope(actor: CatalogActor): CatalogScope {
  return actor.managementScope ?? 'own';
}

function scopeOwner(actor: CatalogActor, scope: CatalogScope): string | null {
  if (scope === 'platform') {
    if (!actor.admin)
      throw new CatalogError('modelhub_unauthorized', 403, 'tenant admin scope required');
    return null;
  }
  return requireUserId(actor);
}

function routeView(route: RouteRecord): RouteView {
  return {
    id: route.id,
    modelCatalogId: route.modelCatalogId,
    providerId: route.providerId,
    upstreamModelId: route.upstreamModelId,
    priority: route.priority,
    weight: route.weight,
    complianceTags: [...route.complianceTags],
    protocol: route.protocol,
    status: route.status,
    routeKind: route.routeKind,
    createdAt: route.createdAt.toISOString(),
    updatedAt: route.updatedAt.toISOString()
  };
}

function grantView(grant: GrantRecord): GrantView {
  return {
    id: grant.id,
    tenantId: grant.tenantId,
    modelCatalogId: grant.modelCatalogId,
    scope: grant.scope,
    subjectId: grant.subjectId,
    status: grant.status,
    createdAt: grant.createdAt.toISOString()
  };
}
