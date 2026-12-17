import {
  assetLocalization,
  modelDefaultSaveSchema,
  modelPreferenceQuerySchema,
  type AssetText
} from '@keeco/contracts';
import { RouteError, RouteReply, type HostRoute } from '@keeco/contracts/host-route';
import type { z } from 'zod';
import type { ModelCatalogService, ModelView, ProviderView } from './catalog/service.js';
import type { CatalogActor, ModelPreferenceRecord } from './catalog/types.js';
import type { DiscoveredModel } from './discovery.js';
import {
  discoverModelsSchema,
  modelCreateSchema,
  modelUpdateSchema,
  paginationQuery,
  preferenceUpdateSchema,
  providerCreateSchema,
  providerUpdateSchema
} from './schemas.js';

export interface ModelCatalogRouteContext {
  /**
   * The caller the host authenticated. `managementScope` is the operation
   * target the host admitted for this path, never a caller-chosen privilege.
   */
  readonly actor: CatalogActor & { readonly managementScope: 'own' | 'platform' };
  readonly service: ModelCatalogService;
  /** Enterprise models the caller reaches through the host's own connections. */
  readonly connected?: {
    list(operation?: 'language' | 'all'): Promise<ModelView[]>;
    defaultView(): Promise<{
      defaultModelId: string;
      effectiveModelId: string | null;
      displayName: AssetText | null;
      available: boolean;
    }>;
    saveDefault(identifier: string): Promise<ModelPreferenceRecord>;
  };
}

type Route = HostRoute<ModelCatalogRouteContext>;
type Handler = Route['handler'];
type Query = Record<string, string | undefined>;

export const invalidModelCatalogRequest = () =>
  new RouteError(400, 'modelhub_invalid_request', 'Request body failed validation');

function bodyOf<T>(schema: z.ZodType<T>, body: unknown): T {
  const parsed = schema.safeParse(body);
  if (!parsed.success) throw invalidModelCatalogRequest();
  return parsed.data;
}

function queryId(query: unknown): string {
  const id = (query as Query | null)?.['id'];
  if (typeof id !== 'string' || !id)
    throw new RouteError(400, 'modelhub_invalid_request', 'Missing required query parameter: id');
  return id;
}

/** Shared catalog rows are managed only by a tenant admin; a caller's own rows by the caller. */
function managing(ctx: ModelCatalogRouteContext) {
  if (ctx.actor.managementScope === 'platform' && !ctx.actor.admin)
    throw new RouteError(403, 'modelhub_unauthorized', 'Tenant admin scope required');
  return ctx.actor;
}

/** Bare `{data}` without paging parameters, a page otherwise. */
export function modelListEnvelope<T>(
  rows: T[],
  query: Query
): { data: T[] } | { data: T[]; pagination: unknown } {
  const parsed = paginationQuery.safeParse({
    current: query['current'] ?? 1,
    pageSize: query['pageSize'] ?? 20
  });
  if (!parsed.success || (query['current'] === undefined && query['pageSize'] === undefined))
    return { data: rows };
  const { current, pageSize } = parsed.data;
  const start = (current - 1) * pageSize;
  return {
    data: rows.slice(start, start + pageSize),
    pagination: { current, pageSize, total: rows.length }
  };
}

export function modelDiscoveryPayload(
  models: readonly DiscoveredModel[],
  pageSizes: readonly number[]
) {
  const rows = models.map((model) => ({
    id: model.upstreamModelId,
    displayName: null,
    ownedBy: model.ownedBy,
    contextLength: model.contextLength ?? null,
    ...(model.maxOutputTokens !== undefined ? { maxOutputTokens: model.maxOutputTokens } : {}),
    ...(model.vision ? { vision: true } : {}),
    ...(model.reasoning ? { reasoning: true } : {}),
    ...(model.providerCapabilities?.length
      ? { providerCapabilities: model.providerCapabilities }
      : {}),
    createdAt: null
  }));
  return {
    data: rows,
    models: rows,
    pagination: {
      pageSize: pageSizes[0] ?? rows.length,
      pagesFetched: pageSizes.length || 1,
      modelsFetched: rows.length,
      total: rows.length,
      hasMore: false,
      truncated: false
    }
  };
}

function defined<T extends object>(value: T) {
  return Object.fromEntries(Object.entries(value).filter(([, entry]) => entry !== undefined)) as {
    [K in keyof T]?: Exclude<T[K], undefined>;
  };
}

const providerPatchSchema = providerUpdateSchema.omit({ id: true });
const modelPatchSchema = modelUpdateSchema.omit({ id: true });

const listProviders: Handler = async (ctx, { query }) => {
  const actor = managing(ctx);
  return modelListEnvelope<ProviderView>(
    await ctx.service.listProviders(actor, actor.managementScope),
    (query ?? {}) as Query
  );
};

const createProvider: Handler = async (ctx, { body }) => {
  const actor = managing(ctx);
  const input = bodyOf(providerCreateSchema, body);
  const provider = await ctx.service.createProvider(actor, {
    providerKey: input.providerKey,
    name: input.name,
    ...(input.alias !== undefined ? { alias: input.alias } : {}),
    baseUrl: input.baseUrl,
    apiKey: input.apiKey ?? null,
    rpmLimit: input.rpmLimit ?? null,
    tpmLimit: input.tpmLimit ?? null,
    spendLimitMicros: input.spendLimitMicros ?? null,
    ...(input.status !== undefined ? { status: input.status } : {})
  });
  return new RouteReply(201, { data: provider });
};

const updateProvider: Handler = async (ctx, { query, body }) => {
  const actor = managing(ctx);
  const id = queryId(query);
  const input = bodyOf(providerPatchSchema, body);
  // A null key and an absent key both leave the stored credential unchanged.
  const provider = await ctx.service.updateProvider(actor, id, {
    ...(input.name !== undefined ? { name: input.name } : {}),
    ...(input.alias !== undefined ? { alias: input.alias } : {}),
    ...(input.baseUrl !== undefined ? { baseUrl: input.baseUrl } : {}),
    ...(input.apiKey != null ? { apiKey: input.apiKey } : {}),
    ...(input.rpmLimit !== undefined ? { rpmLimit: input.rpmLimit } : {}),
    ...(input.tpmLimit !== undefined ? { tpmLimit: input.tpmLimit } : {}),
    ...(input.spendLimitMicros !== undefined ? { spendLimitMicros: input.spendLimitMicros } : {}),
    ...(input.status !== undefined ? { status: input.status } : {})
  });
  return { data: provider };
};

const discoverProviderModels: Handler = async (ctx, { body }) => {
  const actor = managing(ctx);
  const input = bodyOf(discoverModelsSchema, body);
  const pageSizes: number[] = [];
  const models = await ctx.service.discoverModels(actor, input.providerId, input.protocol, (size) =>
    pageSizes.push(size)
  );
  return modelDiscoveryPayload(models, pageSizes);
};

const listModels: Handler = async (ctx, input) => {
  const actor = managing(ctx);
  const query = (input.query ?? {}) as Query;
  const rows = await ctx.service.listModels(actor, actor.managementScope, {
    ...(query['providerId'] !== undefined ? { providerId: query['providerId'] } : {}),
    ...(query['status'] !== undefined ? { status: query['status'] } : {})
  });
  const search = query['search']?.trim().toLowerCase() ?? '';
  const source = query['modelSource'];
  const providers = search ? await ctx.service.listProviders(actor, actor.managementScope) : [];
  const providerIds = new Set(
    providers
      .filter((p) => [p.name, p.providerKey].some((value) => value.toLowerCase().includes(search)))
      .map((p) => p.id)
  );
  const filtered = rows.filter((model) => {
    if (source && source !== (model.modelSource ?? 'unknown')) return false;
    if (!search || providerIds.has(model.providerId)) return true;
    return [
      model.name,
      model.modelId,
      model.baseModelName,
      model.upstreamModelId,
      model.upstreamModelName,
      ...model.legacyModelIds,
      ...Object.values(model.i18n?.translations ?? {}).map((translation) => translation['name'])
    ].some((value) => value?.toLowerCase().includes(search));
  });
  const sort = query['sort'];
  if (
    sort === 'displayName' ||
    sort === 'modelId' ||
    sort === 'contextLength' ||
    sort === 'status'
  ) {
    const direction = query['order'] === 'desc' ? -1 : 1;
    filtered.sort((a, b) => {
      let comparison: number;
      if (sort === 'contextLength') comparison = (a.contextLength ?? 0) - (b.contextLength ?? 0);
      else if (sort === 'displayName')
        comparison = (a.name ?? a.modelId).localeCompare(b.name ?? b.modelId);
      else comparison = a[sort].localeCompare(b[sort]);
      return direction * comparison || a.id.localeCompare(b.id);
    });
  }
  const current = query['current'] ?? query['page'];
  return modelListEnvelope(filtered, current ? { ...query, current } : query);
};

const createModel: Handler = async (ctx, { body }) => {
  const actor = managing(ctx);
  const input = bodyOf(modelCreateSchema, body);
  const model = await ctx.service.createModel(actor, {
    providerId: input.providerId,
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
    ...(input.status !== undefined ? { status: input.status } : {}),
    ...(input.protocol !== undefined ? { protocol: input.protocol } : {})
  });
  return new RouteReply(201, { data: model });
};

const updateModel: Handler = async (ctx, { query, body }) => {
  const actor = managing(ctx);
  const id = queryId(query);
  return {
    data: await ctx.service.updateModel(actor, id, defined(bodyOf(modelPatchSchema, body)))
  };
};

const availableModels: Handler = async (ctx, input) => {
  const query = (input.query ?? {}) as Query;
  const view =
    query['view'] === 'authoring' || query['view'] === 'execution' ? query['view'] : 'full';
  const operation =
    query['operation'] === 'embedding' || query['operation'] === 'all'
      ? query['operation']
      : 'language';
  const rows = await ctx.service.listModelsForUser(ctx.actor, view, operation);
  if (
    ctx.connected &&
    (view === 'execution' || (view === 'full' && operation === 'all')) &&
    operation !== 'embedding'
  )
    rows.push(...(await ctx.connected.list(operation)));
  return modelListEnvelope<ModelView>(rows, query);
};

const defaultModel = (ctx: ModelCatalogRouteContext) =>
  ctx.connected ? ctx.connected.defaultView() : ctx.service.defaultPreferenceView(ctx.actor);

// The legacy scope and display name never select a write target or grant access.
function savePreference(ctx: ModelCatalogRouteContext, defaultModelId: string) {
  return ctx.connected && defaultModelId.startsWith('connected/')
    ? ctx.connected.saveDefault(defaultModelId)
    : ctx.service.savePreference(ctx.actor, { defaultModelId, modelScope: 'personal' });
}

const saveDefaultModel: Handler = async (ctx, { body }) => {
  await savePreference(ctx, bodyOf(modelDefaultSaveSchema, body).defaultModelId);
  return defaultModel(ctx);
};

const readModelPreference: Handler = async (ctx, { query }) => {
  const { modelScope } = bodyOf(modelPreferenceQuerySchema, query);
  return { data: await ctx.service.getPreference(ctx.actor, modelScope) };
};

const saveModelPreference = async (ctx: ModelCatalogRouteContext, { body }: { body: unknown }) => {
  const { defaultModelId } = bodyOf(preferenceUpdateSchema, body);
  return { data: await savePreference(ctx, defaultModelId) };
};

export const listOwnProvidersRoute = {
  method: 'GET',
  path: '/api/self/v1/maas/providers',
  operation: 'model.settings.get' as const,
  handler: listProviders
} satisfies Route;

export const listModelServicesRoute = {
  method: 'GET',
  path: '/api/self/v1/maas/model-services',
  operation: 'model.settings.get' as const,
  handler: async (ctx) => ({ data: await ctx.service.modelServices(ctx.actor) })
} satisfies Route;

export const createOwnProviderRoute = {
  method: 'POST',
  path: '/api/self/v1/maas/providers',
  operation: 'model.provider.save' as const,
  handler: createProvider
} satisfies Route;

export const updateOwnProviderRoute = {
  method: 'POST',
  path: '/api/self/v1/maas/providers/update',
  operation: 'model.provider.save' as const,
  handler: updateProvider
} satisfies Route;

export const discoverOwnProviderModelsRoute = {
  method: 'POST',
  path: '/api/self/v1/maas/providers/discover-models',
  operation: 'model.provider.discover' as const,
  handler: discoverProviderModels
} satisfies Route;

export const listOwnModelsRoute = {
  method: 'GET',
  path: '/api/self/v1/maas/models',
  operation: 'model.settings.get' as const,
  handler: listModels
} satisfies Route;

export const createOwnModelRoute = {
  method: 'POST',
  path: '/api/self/v1/maas/models',
  operation: 'model.model.save' as const,
  handler: createModel
} satisfies Route;

export const updateOwnModelRoute = {
  method: 'POST',
  path: '/api/self/v1/maas/models/update',
  operation: 'model.model.save' as const,
  handler: updateModel
} satisfies Route;

/** The caller's own providers and models. */
export const ownModelCatalogRoutes = [
  listOwnProvidersRoute,
  listModelServicesRoute,
  createOwnProviderRoute,
  updateOwnProviderRoute,
  discoverOwnProviderModelsRoute,
  listOwnModelsRoute,
  createOwnModelRoute,
  updateOwnModelRoute
];

/** The same operations on the target the query's `scope` selects. */
export const managedModelCatalogRoutes = [
  {
    method: 'GET',
    path: '/api/v1/model-providers',
    operation: 'model.providers.list',
    handler: listProviders
  },
  {
    method: 'POST',
    path: '/api/v1/model-providers',
    operation: 'model.providers.create',
    handler: createProvider
  },
  {
    method: 'POST',
    path: '/api/v1/model-providers/update',
    operation: 'model.providers.update',
    handler: updateProvider
  },
  {
    method: 'POST',
    path: '/api/v1/model-providers/discover-models',
    operation: 'model.providers.discover',
    handler: discoverProviderModels
  },
  {
    method: 'GET',
    path: '/api/v1/model-services/connections',
    operation: 'model.services.connections',
    handler: async (ctx) => ({ data: await ctx.service.modelServiceConnections(ctx.actor) })
  },
  { method: 'GET', path: '/api/v1/models', operation: 'model.models.list', handler: listModels },
  {
    method: 'POST',
    path: '/api/v1/models',
    operation: 'model.models.create',
    handler: createModel
  },
  {
    method: 'POST',
    path: '/api/v1/models/update',
    operation: 'model.models.update',
    handler: updateModel
  }
] satisfies Route[];

export const availableModelsRoute = {
  method: 'GET',
  path: '/api/self/v1/models',
  operation: 'model.catalog' as const,
  handler: availableModels
} satisfies Route;

export const defaultModelRoute = {
  method: 'GET',
  path: '/api/self/v1/models/default',
  operation: 'model.default.get' as const,
  handler: defaultModel
} satisfies Route;

export const saveDefaultModelRoute = {
  method: 'POST',
  path: '/api/self/v1/models/default',
  operation: 'model.default.save' as const,
  handler: saveDefaultModel
} satisfies Route;

export const saveModelPreferenceRoute = {
  method: 'POST',
  path: '/api/self/v1/runtime/model-preference/update',
  operation: 'model.settings.save' as const,
  handler: saveModelPreference
} satisfies Route;

export const modelPreferenceRoutes = [
  saveModelPreferenceRoute,
  {
    method: 'POST',
    path: '/api/v1/models/preference/update',
    operation: 'model.settings.save',
    handler: saveModelPreference
  },
  {
    method: 'GET',
    path: '/api/self/v1/runtime/model-preference',
    operation: 'model.preference.get',
    handler: readModelPreference
  },
  {
    method: 'GET',
    path: '/api/v1/models/preference',
    operation: 'model.preference.get',
    handler: readModelPreference
  }
] satisfies Route[];

/** The models the caller may use, and the caller's default among them. */
export const authorizedModelRoutes = [
  availableModelsRoute,
  {
    method: 'GET',
    path: '/api/v1/models/available',
    operation: 'model.catalog',
    handler: availableModels
  },
  defaultModelRoute,
  saveDefaultModelRoute
] satisfies Route[];
