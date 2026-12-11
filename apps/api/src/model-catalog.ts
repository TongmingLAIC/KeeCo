import type { LanguageProtocol } from '@keeco/contracts/language-protocol';
import { enableProviderModels, enableProviderModelsSchema } from './enable-provider-models.js';
import { TTS_SPEECH_PROTOCOL } from './speech-models.js';
import { registerModelVideoManagementRoutes } from './model-video-management.js';
import { assetLocalization } from '@keeco/contracts';
import type { FastifyInstance, FastifyReply, FastifyRequest, RouteHandlerMethod } from 'fastify';
import type { ZodType } from 'zod';
import type { ModelGraphStore } from './storage/model-graph-store.js';
import { protocolRouteGraphSchema } from '@keeco/model-gateway';
import type {
  CatalogActor,
  DiscoveredModel,
  ModelCatalogService,
  ModelPublicationRevisionService,
  ModelView,
  ProviderView,
  RouteView
} from '@keeco/model-gateway';
import {
  CatalogError,
  modelCheckResult,
  discoverModelsSchema,
  grantCreateSchema,
  modelCreateSchema,
  modelRouteCreateSchema,
  modelRouteUpdateSchema,
  modelUpdateSchema,
  paginationQuery,
  preferenceUpdateSchema,
  personalModelConnectionCheckSchema,
  providerCreateSchema,
  providerUpdateSchema
} from '@keeco/model-gateway';

const graphBody = protocolRouteGraphSchema;

export interface ModelCatalogRouteOptions {
  service: ModelCatalogService;
  videoGateway?: import('@keeco/model-gateway').VideoGateway | null;
  graphs?: ModelGraphStore;
  sourceAuthor?: (
    request: FastifyRequest,
    actor: CatalogActor
  ) => Promise<import('@keeco/model-gateway').ModelSourceAuthor | undefined>;
  /** Real inference through the composition's authorized, metered gateway. */
  checkModel?: (actor: CatalogActor, identifier: string, signal: AbortSignal) => Promise<void>;
  canEnableProviderModels?: (actor: CatalogActor, granting: boolean) => Promise<boolean>;
  /**
   * Called after a speech-synthesis model is deleted, with its catalog id.
   * Voices saved for a model are keyed by that id, which is never reused, so
   * whatever kept them has to forget them here.
   */
  onSpeechModelRemoved?: (request: FastifyRequest, modelId: string) => Promise<void>;
  validateGrantSubject?: (
    actor: CatalogActor,
    scope: 'tenant' | 'team' | 'user',
    subjectId: string
  ) => Promise<boolean>;
  revisions?: ModelPublicationRevisionService | null;
  /** Personal host resource federation; management catalog remains local. */
  connected?: {
    list(actor: CatalogActor, operation?: 'language' | 'all'): Promise<ModelView[]>;
    defaultView(actor: CatalogActor): Promise<{
      defaultModelId: string;
      effectiveModelId: string | null;
      displayName: import('@keeco/contracts').AssetText | null;
      available: boolean;
    }>;
    saveDefault(actor: CatalogActor, identifier: string): Promise<void>;
  };
  /**
   * Actor resolution is P01/P00 territory (session/token identity → tenant +
   * user + admin bit). Injected here so this file only trusts what the real
   * auth layer asserts; dev wiring passes an explicit fixture.
   */
  resolveActor: (request: FastifyRequest) => CatalogActor | Promise<CatalogActor>;
}

interface QueryParams {
  current?: string;
  pageSize?: string;
  [key: string]: string | undefined;
}

/** Legacy list envelope: bare {data} without paging params, paginated otherwise. */
function envelope<T>(
  rows: T[],
  query: QueryParams
): { data: T[] } | { data: T[]; pagination: unknown } {
  const parsed = paginationQuery.safeParse({
    current: query['current'] ?? 1,
    pageSize: query['pageSize'] ?? 20
  });
  if (!parsed.success || (query['current'] === undefined && query['pageSize'] === undefined)) {
    return { data: rows };
  }
  const { current, pageSize } = parsed.data;
  const start = (current - 1) * pageSize;
  return {
    data: rows.slice(start, start + pageSize),
    pagination: { current, pageSize, total: rows.length }
  };
}

/**
 * Legacy discovery envelope: items under both `data` and the `models` compat
 * alias, plus the provider-discovery pagination block.
 */
function discoveryPayload(
  models: readonly DiscoveredModel[],
  pageSizes: readonly number[]
): {
  data: unknown[];
  models: unknown[];
  pagination: {
    pageSize: number;
    pagesFetched: number;
    modelsFetched: number;
    total: number;
    hasMore: boolean;
    truncated: boolean;
  };
} {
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

function sendCatalogError(error: unknown, request: FastifyRequest, reply: FastifyReply): boolean {
  if (!(error instanceof CatalogError)) return false;
  reply.code(error.httpStatus).send({
    error: { code: error.code, message: error.message, requestId: request.id }
  });
  return true;
}

function invalidBody(request: FastifyRequest, reply: FastifyReply): FastifyReply {
  return reply.code(400).send({
    error: {
      code: 'modelhub_invalid_request',
      message: 'Request body failed validation',
      requestId: request.id
    }
  });
}

function invalidQuery(request: FastifyRequest, reply: FastifyReply, name: string): FastifyReply {
  return reply.code(400).send({
    error: {
      code: 'modelhub_invalid_request',
      message: `Missing required query parameter: ${name}`,
      requestId: request.id
    }
  });
}

/**
 * Legacy update/delete calls address the row through the query string
 * (`/update?id=…`, `/model-routes/update?routeId=…`) with the patch in the body.
 */
function requireQueryId(
  request: FastifyRequest,
  reply: FastifyReply,
  name: 'id' | 'routeId'
): string | null {
  const value = (request.query as QueryParams)[name];
  if (!value) {
    invalidQuery(request, reply, name);
    return null;
  }
  return value;
}

/** Drop undefined keys so "absent" (not "explicit undefined") reaches the patch types. */
type Compacted<T> = { [K in keyof T]?: Exclude<T[K], undefined> };
function compact<T extends object>(value: T): Compacted<T> {
  const out: Record<string, unknown> = {};
  for (const [key, entry] of Object.entries(value)) {
    if (entry !== undefined) out[key] = entry;
  }
  return out as Compacted<T>;
}

function parseBody<T>(schema: ZodType<T>, request: FastifyRequest, reply: FastifyReply): T | null {
  const parsed = schema.safeParse(request.body);
  if (!parsed.success) {
    invalidBody(request, reply);
    return null;
  }
  return parsed.data;
}

/** providerCreateSchema → ProviderInput, dropping undefined optionals. */
function providerInput(body: {
  providerKey: string;
  name: string;
  alias?: string | undefined;
  baseUrl: string;
  apiKey?: string | null | undefined;
  rpmLimit?: number | null | undefined;
  tpmLimit?: number | null | undefined;
  spendLimitMicros?: number | null | undefined;
  status?: 'active' | 'disabled' | undefined;
}) {
  return {
    providerKey: body.providerKey,
    name: body.name,
    ...(body.alias !== undefined ? { alias: body.alias } : {}),
    baseUrl: body.baseUrl,
    apiKey: body.apiKey ?? null,
    rpmLimit: body.rpmLimit ?? null,
    tpmLimit: body.tpmLimit ?? null,
    spendLimitMicros: body.spendLimitMicros ?? null,
    ...(body.status !== undefined ? { status: body.status } : {})
  };
}

function providerPatch(body: {
  name?: string | undefined;
  alias?: string | undefined;
  baseUrl?: string | undefined;
  apiKey?: string | null | undefined;
  rpmLimit?: number | null | undefined;
  tpmLimit?: number | null | undefined;
  spendLimitMicros?: number | null | undefined;
  status?: 'active' | 'disabled' | undefined;
}) {
  // JSON null and absent both mean "unchanged" (legacy Go pointer semantics).
  return {
    ...(body.name !== undefined ? { name: body.name } : {}),
    ...(body.alias !== undefined ? { alias: body.alias } : {}),
    ...(body.baseUrl !== undefined ? { baseUrl: body.baseUrl } : {}),
    ...(body.apiKey != null ? { apiKey: body.apiKey } : {}),
    ...(body.rpmLimit !== undefined ? { rpmLimit: body.rpmLimit } : {}),
    ...(body.tpmLimit !== undefined ? { tpmLimit: body.tpmLimit } : {}),
    ...(body.spendLimitMicros !== undefined ? { spendLimitMicros: body.spendLimitMicros } : {}),
    ...(body.status !== undefined ? { status: body.status } : {})
  };
}

function requireAdmin(actor: CatalogActor, request: FastifyRequest, reply: FastifyReply): boolean {
  if (actor.admin) return true;
  reply.code(403).send({
    error: {
      code: 'modelhub_unauthorized',
      message: 'Tenant admin scope required',
      requestId: request.id
    }
  });
  return false;
}

// Body schemas for the query-addressed legacy calls: the row id rides in the
// query string, so the body schemas drop it.
const providerPatchSchema = providerUpdateSchema.omit({ id: true });
const modelPatchSchema = modelUpdateSchema.omit({ id: true });
const routePatchSchema = modelRouteUpdateSchema.omit({ id: true });
const routeCreateBodySchema = modelRouteCreateSchema.omit({ modelCatalogId: true });

/**
 * One catalog API with explicit operation scope. Existing unqualified
 * management URLs retain their shared-catalog default; scope=own selects the
 * authenticated user's resources regardless of their administrative roles.
 * Legacy self URLs are thin aliases. Credentials remain write-only.
 */
export function registerModelCatalogRoutes(
  app: FastifyInstance,
  options: ModelCatalogRouteOptions
): void {
  const { service, resolveActor } = options;
  registerModelVideoManagementRoutes(app, options);
  const sourceAuthors = new WeakMap<
    FastifyRequest,
    import('@keeco/model-gateway').ModelSourceAuthor
  >();

  /**
   * Speech models carry saved voices elsewhere, keyed by catalog id. After the
   * catalog has let one go, that other record is dangling: the id is never
   * reused, so it cannot match a model added later. The hook's failure is
   * logged and swallowed; the deletion already happened and cannot be undone.
   */
  const forgetSpeechModels = async (request: FastifyRequest, modelIds: readonly string[]) => {
    const hook = options.onSpeechModelRemoved;
    if (!hook) return;
    for (const modelId of modelIds)
      await hook(request, modelId).catch((cause: unknown) => {
        request.log.error(
          { cause, modelId },
          'speech model removed but its saved voices were not forgotten'
        );
      });
  };
  const speechModelIds = (models: readonly ModelView[]): string[] =>
    models
      .filter((model) => model.nativeProtocols?.includes(TTS_SPEECH_PROTOCOL))
      .map((model) => model.id);
  const speechModelIdsFromRoutes = (routes: readonly RouteView[]): string[] => {
    const ids = new Set(
      routes
        .filter((route) => route.protocol === TTS_SPEECH_PROTOCOL)
        .map((route) => route.modelCatalogId)
    );
    return [...ids];
  };

  const actor = async (
    request: FastifyRequest
  ): Promise<CatalogActor & { managementScope: 'own' | 'platform' }> => {
    const who = await resolveActor(request);
    const query = request.query as QueryParams;
    const selected = {
      ...who,
      managementScope: query['scope'] === 'own' ? ('own' as const) : ('platform' as const)
    };
    const sourceAuthor = sourceAuthors.get(request);
    if (sourceAuthor) return { ...selected, sourceAuthor };
    return selected;
  };

  // A legacy alias only maps its fixed query; authorization stays in the shared handler.
  const mapCatalogQuery =
    (fixed: Record<string, string> = {}) =>
    async (request: FastifyRequest, reply: FastifyReply): Promise<void | FastifyReply> => {
      const query = { ...(request.query as QueryParams), ...fixed };
      request.query = query;
      const targetBody = request.body as { enterpriseId?: unknown } | undefined;
      if (
        targetBody?.enterpriseId !== undefined &&
        targetBody.enterpriseId !== query['enterpriseId']
      )
        return invalidBody(request, reply);
      if (
        query['scope'] !== undefined &&
        query['scope'] !== 'own' &&
        query['scope'] !== 'platform'
      ) {
        return reply.code(400).send({
          error: {
            code: 'modelhub_invalid_request',
            message: 'scope must be own or platform',
            requestId: request.id
          }
        });
      }
    };

  // Management authentication selects the resource actor in an earlier preHandler.
  app.addHook('preHandler', async (request, reply) => {
    // Only semantic CRUD authors source evidence; checks/defaults/grants keep their existing authority.
    const path = request.url.split('?')[0]!;
    if (
      request.method === 'POST' &&
      options.sourceAuthor &&
      /^\/api\/(?:v1\/(?:model-providers|models|model-routes)|self\/v1\/maas\/(?:providers|models))(?:\/(?:update|delete|routes))?$/.test(
        path
      )
    ) {
      try {
        const author = await options.sourceAuthor(request, await actor(request));
        if (author) sourceAuthors.set(request, author);
      } catch (error) {
        if (sendCatalogError(error, request, reply)) return reply;
        throw error;
      }
    }
  });

  const handle = async <T>(
    request: FastifyRequest,
    reply: FastifyReply,
    fn: () => Promise<T>
  ): Promise<FastifyReply | T> => {
    try {
      return await fn();
    } catch (error) {
      if (sendCatalogError(error, request, reply)) return reply;
      throw error;
    }
  };

  // ---- /api/v1/model-providers (tenant admin, platform scope) ----

  app.post('/api/v1/models/:id/publication-revisions', async (request, reply) => {
    const who = await resolveActor(request);
    return handle(request, reply, async () => {
      if (!who.userId) throw new CatalogError('modelhub_unauthorized', 401, 'Login required');
      if (!options.revisions)
        throw new CatalogError('modelhub_unavailable', 503, 'Model revision authority unavailable');
      if (
        request.body !== undefined &&
        (request.body === null ||
          typeof request.body !== 'object' ||
          Array.isArray(request.body) ||
          Object.keys(request.body).length !== 0)
      )
        return invalidBody(request, reply);
      const { id } = request.params as { id: string };
      const revision = await options.revisions.capture(
        {
          tenantId: who.tenantId,
          userId: who.userId,
          ...(who.accountAuthentication ? { accountAuthentication: who.accountAuthentication } : {})
        },
        id
      );
      // Use authorization permits publishing a reference, not revealing a
      // provider's private network address or credential information.
      return reply.code(201).send({
        modelId: revision.modelId,
        catalogId: revision.catalogId,
        ingressProtocol: revision.ingressProtocol,
        revisionDigest: revision.revisionDigest,
        routeRevisionDigest: revision.routeRevisionDigest,
        policyDigest: revision.policyDigest
      });
    });
  });

  const onGETModelProviders: RouteHandlerMethod = async (request, reply) => {
    const who = await actor(request);
    if (who.managementScope === 'platform' && !requireAdmin(who, request, reply)) return reply;
    return handle(request, reply, async () => {
      const rows = await service.listProviders(who, who.managementScope);
      return envelope<ProviderView>(rows, request.query as QueryParams);
    });
  };
  app.get('/api/v1/model-providers', { preValidation: mapCatalogQuery() }, onGETModelProviders);
  app.get(
    '/api/self/v1/maas/providers',
    { preValidation: mapCatalogQuery({ scope: 'own' }) },
    onGETModelProviders
  );

  const onPOSTModelProviders: RouteHandlerMethod = async (request, reply) => {
    const who = await actor(request);
    if (who.managementScope === 'platform' && !requireAdmin(who, request, reply)) return reply;
    const body = parseBody(providerCreateSchema, request, reply);
    if (!body) return reply;
    return handle(request, reply, async () => {
      const provider = await service.createProvider(who, providerInput(body));
      return reply.code(201).send({ data: provider });
    });
  };
  app.post('/api/v1/model-providers', { preValidation: mapCatalogQuery() }, onPOSTModelProviders);
  app.post(
    '/api/self/v1/maas/providers',
    { preValidation: mapCatalogQuery({ scope: 'own' }) },
    onPOSTModelProviders
  );

  const onPOSTModelProvidersUpdate: RouteHandlerMethod = async (request, reply) => {
    const who = await actor(request);
    if (who.managementScope === 'platform' && !requireAdmin(who, request, reply)) return reply;
    const id = requireQueryId(request, reply, 'id');
    if (!id) return reply;
    const body = parseBody(providerPatchSchema, request, reply);
    if (!body) return reply;
    return handle(request, reply, async () => {
      const provider = await service.updateProvider(who, id, providerPatch(body));
      return { data: provider };
    });
  };
  app.post(
    '/api/v1/model-providers/update',
    { preValidation: mapCatalogQuery() },
    onPOSTModelProvidersUpdate
  );
  app.post(
    '/api/self/v1/maas/providers/update',
    { preValidation: mapCatalogQuery({ scope: 'own' }) },
    onPOSTModelProvidersUpdate
  );

  const onPOSTModelProvidersDelete: RouteHandlerMethod = async (request, reply) => {
    const who = await actor(request);
    if (who.managementScope === 'platform' && !requireAdmin(who, request, reply)) return reply;
    const id = requireQueryId(request, reply, 'id');
    if (!id) return reply;
    return handle(request, reply, async () => {
      // Read the connection's speech models first: once it is gone they are too.
      const speech = options.onSpeechModelRemoved
        ? speechModelIds(await service.listModels(who, who.managementScope, { providerId: id }))
        : [];
      await service.deleteProvider(who, id);
      await forgetSpeechModels(request, speech);
      return { data: { id, status: 'deleted' } };
    });
  };
  app.post(
    '/api/v1/model-providers/delete',
    { preValidation: mapCatalogQuery() },
    onPOSTModelProvidersDelete
  );
  app.post(
    '/api/self/v1/maas/providers/delete',
    { preValidation: mapCatalogQuery({ scope: 'own' }) },
    onPOSTModelProvidersDelete
  );

  const discover = async (who: CatalogActor, id: string, protocol?: LanguageProtocol) => {
    const pageSizes: number[] = [];
    const models = await service.discoverModels(who, id, protocol, (size) => pageSizes.push(size));
    return discoveryPayload(models, pageSizes);
  };

  const onPOSTModelProvidersDiscoverModels: RouteHandlerMethod = async (request, reply) => {
    const who = await actor(request);
    if (who.managementScope === 'platform' && !requireAdmin(who, request, reply)) return reply;
    const body = parseBody(discoverModelsSchema, request, reply);
    if (!body) return reply;
    return handle(request, reply, () => discover(who, body.providerId, body.protocol));
  };
  app.post(
    '/api/v1/model-providers/discover-models',
    { preValidation: mapCatalogQuery() },
    onPOSTModelProvidersDiscoverModels
  );
  app.post(
    '/api/self/v1/maas/providers/discover-models',
    { preValidation: mapCatalogQuery({ scope: 'own' }) },
    onPOSTModelProvidersDiscoverModels
  );

  if (options.canEnableProviderModels && options.validateGrantSubject) {
    const { canEnableProviderModels, validateGrantSubject } = options;
    const enable =
      (requireTeam: boolean): RouteHandlerMethod =>
      async (request, reply) => {
        const who = await actor(request);
        const schema = requireTeam
          ? enableProviderModelsSchema.required({ teamId: true })
          : enableProviderModelsSchema;
        const body = parseBody(schema, request, reply);
        if (!body) return reply;
        return handle(request, reply, async () => {
          if (
            who.managementScope !== 'platform' ||
            !who.admin ||
            (request.query as QueryParams).enterpriseId !== who.tenantId ||
            !(await canEnableProviderModels(who, Boolean(body.teamId)))
          )
            throw new CatalogError(
              'modelhub_unauthorized',
              403,
              body.teamId
                ? '需要本企业的模型管理和团队模型授权权限。'
                : '需要本企业的模型管理权限。'
            );
          if (body.teamId && !(await validateGrantSubject(who, 'team', body.teamId)))
            throw new CatalogError('modelhub_invalid_request', 400, '请选择本企业的有效团队。');
          const sourceAuthor = await options.sourceAuthor?.(request, who);
          return enableProviderModels(service, sourceAuthor ? { ...who, sourceAuthor } : who, body);
        });
      };
    app.post('/api/v1/model-providers/enable', { preValidation: mapCatalogQuery() }, enable(false));
    app.post(
      '/api/v1/model-providers/enable-for-team',
      { preValidation: mapCatalogQuery() },
      enable(true)
    );
  }

  const onPOSTModelProvidersModelsCheck: RouteHandlerMethod = async (request, reply) => {
    const who = await actor(request);
    if (who.managementScope === 'platform' && !requireAdmin(who, request, reply)) return reply;
    const id = requireQueryId(request, reply, 'id');
    if (!id) return reply;
    return handle(request, reply, () => discover(who, id));
  };
  app.post(
    '/api/v1/model-providers/models/check',
    { preValidation: mapCatalogQuery() },
    onPOSTModelProvidersModelsCheck
  );

  const onPOSTModelProvidersProtocolsCheck: RouteHandlerMethod = async (request, reply) => {
    const who = await actor(request);
    if (who.managementScope === 'platform' && !requireAdmin(who, request, reply)) return reply;
    const query = request.query as QueryParams;
    const id = query['id'];
    const protocol = query['protocol'];
    if (!id || !protocol) {
      if (!id) return invalidQuery(request, reply, 'id');
      return invalidQuery(request, reply, 'protocol');
    }
    return handle(request, reply, async () => {
      const check = await service.checkProtocol(who, id, protocol);
      return { data: check };
    });
  };
  app.post(
    '/api/v1/model-providers/protocols/check',
    { preValidation: mapCatalogQuery() },
    onPOSTModelProvidersProtocolsCheck
  );

  const onGETModelProvidersProtocolChecks: RouteHandlerMethod = async (request, reply) => {
    const who = await actor(request);
    if (who.managementScope === 'platform' && !requireAdmin(who, request, reply)) return reply;
    const query = request.query as QueryParams;
    const id = query['id'];
    if (!id) return invalidQuery(request, reply, 'id');
    return handle(request, reply, async () => {
      const limit = Math.min(Math.max(Number(query['limit'] ?? 50) || 50, 1), 200);
      const checks = await service.listProtocolChecks(who, id, limit);
      return { data: checks };
    });
  };
  app.get(
    '/api/v1/model-providers/protocol-checks',
    { preValidation: mapCatalogQuery() },
    onGETModelProvidersProtocolChecks
  );

  app.post(
    '/api/self/v1/maas/providers/test-connection',
    { preValidation: mapCatalogQuery({ scope: 'own' }) },
    async (request, reply) => {
      const who = await actor(request);
      const body = parseBody(personalModelConnectionCheckSchema, request, reply);
      if (!body) return reply;
      return handle(request, reply, async () => ({
        data: await service.checkProtocol(who, body.providerId, body.protocol, body.upstreamModelId)
      }));
    }
  );

  // Catalog policy is separate from each person's saved preference.
  app.get('/api/v1/models/catalog-default', async (request, reply) => {
    const who = await actor(request);
    if (!requireAdmin(who, request, reply)) return reply;
    return handle(request, reply, () => service.catalogDefaultView(who));
  });
  app.post('/api/v1/models/catalog-default', async (request, reply) => {
    const who = await actor(request);
    if (!requireAdmin(who, request, reply)) return reply;
    const body = request.body as { modelCatalogId?: unknown } | null;
    if (typeof body?.modelCatalogId !== 'string' || !body.modelCatalogId)
      return reply.code(400).send({ error: { code: 'modelhub_invalid_request' } });
    return handle(request, reply, () =>
      service.setCatalogDefault(who, body.modelCatalogId as string)
    );
  });

  // ---- /api/v1/models (tenant admin, platform catalog) ----

  if (options.graphs) {
    const graphs = options.graphs;
    const readGraph =
      (self: boolean): RouteHandlerMethod =>
      async (request, reply) => {
        const who = await actor(request);
        if (!self && !requireAdmin(who, request, reply)) return reply;
        const id = (request.query as QueryParams)[self ? 'modelId' : 'id'];
        if (!id) return invalidQuery(request, reply, self ? 'modelId' : 'id');
        return handle(request, reply, async () => {
          const model = self
            ? await service.getAvailableModel(who, id)
            : await service.getModel({ ...who, managementScope: 'platform' }, id);
          const row = await graphs.get(model.tenantId, model.id);
          if (!row) throw new CatalogError('modelhub_not_found', 404, 'Model not found');
          return row.graph ?? { modelId: model.id, protocols: [], edges: [] };
        });
      };
    app.get('/api/v1/models/protocol-route-graph', readGraph(false));
    app.get('/api/self/v1/models/protocol-route-graph', readGraph(true));
    app.post('/api/v1/models/protocol-route-graph/verify', async (request, reply) => {
      const who = await actor(request);
      if (!requireAdmin(who, request, reply)) return reply;
      const graph = parseBody(graphBody, request, reply);
      if (!graph) return reply;
      return handle(request, reply, async () => {
        const model = await service.getModel(
          { ...who, managementScope: 'platform' },
          graph.modelId
        );
        const routes = await service.listRoutes({ ...who, managementScope: 'platform' }, model.id);
        const edges = graph.edges
          .filter((edge) => edge.strategy !== 'reject')
          .map((edge) => {
            const available = routes.some(
              (route) =>
                route.status === 'enabled' &&
                route.protocol === edge.upstreamProtocol &&
                (graph.routing?.requiredTags ?? []).every((tag) =>
                  route.complianceTags.includes(tag)
                )
            );
            return {
              ...edge,
              status: available ? 'ok' : 'failed',
              code: available ? 'configuration_valid' : 'route_unavailable',
              message: available ? '配置有效；尚未进行供应商实调用验证' : '缺少符合条件的启用通道'
            };
          });
        const failedCount = edges.filter((edge) => edge.status === 'failed').length;
        return {
          modelId: model.id,
          status: failedCount ? 'failed' : 'ok',
          openEdgeCount: edges.length,
          okCount: edges.length - failedCount,
          failedCount,
          edges
        };
      });
    });
    app.post('/api/v1/models/protocol-route-graph/upsert', async (request, reply) => {
      const who = await actor(request);
      if (!requireAdmin(who, request, reply)) return reply;
      const id = requireQueryId(request, reply, 'id');
      if (!id) return reply;
      const graph = parseBody(graphBody, request, reply);
      if (!graph) return reply;
      if (graph.modelId !== id) return invalidBody(request, reply);
      return handle(request, reply, async () => {
        const model = await service.getModel({ ...who, managementScope: 'platform' }, id);
        const persisted = {
          ...graph,
          routing: graph.routing ?? {
            version: 1 as const,
            strategy: 'priority' as const,
            maxAttempts: 1,
            retryStatuses: [429, 503],
            requiredTags: [],
            cooldownMs: 30_000
          }
        };
        if (!who.userId)
          throw new CatalogError(
            'model_not_authorized',
            403,
            'A user identity is required to change model routing'
          );
        if (!(await graphs.set(model.tenantId, model.id, persisted, who.userId)))
          throw new CatalogError('modelhub_not_found', 404, 'Model not found');
        return persisted;
      });
    });
  }

  const onGETModels: RouteHandlerMethod = async (request, reply) => {
    const who = await actor(request);
    if (who.managementScope === 'platform' && !requireAdmin(who, request, reply)) return reply;
    const query = request.query as QueryParams;
    return handle(request, reply, async () => {
      const rows = await service.listModels(who, who.managementScope, {
        ...(query['providerId'] !== undefined ? { providerId: query['providerId'] } : {}),
        ...(query['status'] !== undefined ? { status: query['status'] } : {})
      });
      const search = query['search']?.trim().toLowerCase() ?? '';
      const source = query['modelSource'];
      const providers = search ? await service.listProviders(who, who.managementScope) : [];
      const providerIds = new Set(
        providers
          .filter((p) =>
            [p.name, p.providerKey].some((value) => value.toLowerCase().includes(search))
          )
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
          if (sort === 'contextLength')
            comparison = (a.contextLength ?? 0) - (b.contextLength ?? 0);
          else if (sort === 'displayName')
            comparison = (a.name ?? a.modelId).localeCompare(b.name ?? b.modelId);
          else comparison = a[sort].localeCompare(b[sort]);
          return direction * comparison || a.id.localeCompare(b.id);
        });
      }
      const current = query['current'] ?? query['page'];
      return envelope(filtered, current ? { ...query, current } : query);
    });
  };
  app.get('/api/v1/models', { preValidation: mapCatalogQuery() }, onGETModels);
  app.get(
    '/api/self/v1/maas/models',
    { preValidation: mapCatalogQuery({ scope: 'own' }) },
    onGETModels
  );

  const onPOSTModels: RouteHandlerMethod = async (request, reply) => {
    const who = await actor(request);
    if (who.managementScope === 'platform' && !requireAdmin(who, request, reply)) return reply;
    const body = parseBody(modelCreateSchema, request, reply);
    if (!body) return reply;
    return handle(request, reply, async () => {
      const model = await service.createModel(who, {
        providerId: body.providerId,
        modelId: body.modelId,
        legacyModelIds: body.legacyModelIds ?? [],
        upstreamModelId: body.upstreamModelId,
        upstreamModelName: body.upstreamModelName ?? null,
        baseModelName: body.baseModelName ?? null,
        ...assetLocalization(body),
        modelVendor: body.modelVendor ?? null,
        modelTypes: body.modelTypes ?? [],
        modelFeatures: body.modelFeatures ?? [],
        protocolCapabilities: body.protocolCapabilities ?? null,
        webSearchEnabled: body.webSearchEnabled ?? false,
        contextLength: body.contextLength ?? null,
        maxOutputTokens: body.maxOutputTokens ?? null,
        modelSource: body.modelSource ?? null,
        pricing: body.pricing ?? null,
        ...(body.status !== undefined ? { status: body.status } : {}),
        ...(body.protocol !== undefined ? { protocol: body.protocol } : {})
      });
      return reply.code(201).send({ data: model });
    });
  };
  app.post('/api/v1/models', { preValidation: mapCatalogQuery() }, onPOSTModels);
  app.post(
    '/api/self/v1/maas/models',
    { preValidation: mapCatalogQuery({ scope: 'own' }) },
    onPOSTModels
  );

  const onPOSTModelsUpdate: RouteHandlerMethod = async (request, reply) => {
    const who = await actor(request);
    if (who.managementScope === 'platform' && !requireAdmin(who, request, reply)) return reply;
    const id = requireQueryId(request, reply, 'id');
    if (!id) return reply;
    const body = parseBody(modelPatchSchema, request, reply);
    if (!body) return reply;
    return handle(request, reply, async () => {
      const model = await service.updateModel(who, id, compact(body));
      return { data: model };
    });
  };
  app.post('/api/v1/models/update', { preValidation: mapCatalogQuery() }, onPOSTModelsUpdate);
  app.post(
    '/api/self/v1/maas/models/update',
    { preValidation: mapCatalogQuery({ scope: 'own' }) },
    onPOSTModelsUpdate
  );

  const onPOSTModelsDelete: RouteHandlerMethod = async (request, reply) => {
    const who = await actor(request);
    if (who.managementScope === 'platform' && !requireAdmin(who, request, reply)) return reply;
    const id = requireQueryId(request, reply, 'id');
    if (!id) return reply;
    return handle(request, reply, async () => {
      // Read the model's routes first: once it is gone they cannot be listed.
      const speech = options.onSpeechModelRemoved
        ? speechModelIdsFromRoutes(await service.listRoutes(who, id))
        : [];
      await service.deleteModel(who, id);
      await forgetSpeechModels(request, speech);
      return { data: { id, status: 'deleted' } };
    });
  };
  app.post('/api/v1/models/delete', { preValidation: mapCatalogQuery() }, onPOSTModelsDelete);
  app.post(
    '/api/self/v1/maas/models/delete',
    { preValidation: mapCatalogQuery({ scope: 'own' }) },
    onPOSTModelsDelete
  );

  const onGETModelsRoutes: RouteHandlerMethod = async (request, reply) => {
    const who = await actor(request);
    if (who.managementScope === 'platform' && !requireAdmin(who, request, reply)) return reply;
    const id = requireQueryId(request, reply, 'id');
    if (!id) return reply;
    return handle(request, reply, async () => {
      const routes = await service.listRoutes(who, id);
      return { data: routes };
    });
  };
  app.get('/api/v1/models/routes', { preValidation: mapCatalogQuery() }, onGETModelsRoutes);

  const onPOSTModelsRoutes: RouteHandlerMethod = async (request, reply) => {
    const who = await actor(request);
    if (who.managementScope === 'platform' && !requireAdmin(who, request, reply)) return reply;
    const id = requireQueryId(request, reply, 'id');
    if (!id) return reply;
    const body = parseBody(routeCreateBodySchema, request, reply);
    if (!body) return reply;
    return handle(request, reply, async () => {
      const route = await service.createManualRoute(who, {
        modelCatalogId: id,
        providerId: body.providerId,
        upstreamModelId: body.upstreamModelId,
        ...(body.priority !== undefined ? { priority: body.priority } : {}),
        ...(body.weight !== undefined ? { weight: body.weight } : {}),
        complianceTags: body.complianceTags ?? [],
        ...(body.protocol !== undefined ? { protocol: body.protocol } : {}),
        ...(body.status !== undefined ? { status: body.status } : {})
      });
      return reply.code(201).send({ data: route });
    });
  };
  app.post('/api/v1/models/routes', { preValidation: mapCatalogQuery() }, onPOSTModelsRoutes);

  // ---- /api/v1/model-routes ----

  const onPOSTModelRoutesUpdate: RouteHandlerMethod = async (request, reply) => {
    const who = await actor(request);
    if (who.managementScope === 'platform' && !requireAdmin(who, request, reply)) return reply;
    const routeId = requireQueryId(request, reply, 'routeId');
    if (!routeId) return reply;
    const body = parseBody(routePatchSchema, request, reply);
    if (!body) return reply;
    return handle(request, reply, async () => {
      const route = await service.updateRoute(who, routeId, compact(body));
      return { data: route };
    });
  };
  app.post(
    '/api/v1/model-routes/update',
    { preValidation: mapCatalogQuery() },
    onPOSTModelRoutesUpdate
  );

  const onPOSTModelRoutesDelete: RouteHandlerMethod = async (request, reply) => {
    const who = await actor(request);
    if (who.managementScope === 'platform' && !requireAdmin(who, request, reply)) return reply;
    const routeId = requireQueryId(request, reply, 'routeId');
    if (!routeId) return reply;
    return handle(request, reply, async () => {
      await service.deleteRoute(who, routeId);
      return { data: { id: routeId, status: 'deleted' } };
    });
  };
  app.post(
    '/api/v1/model-routes/delete',
    { preValidation: mapCatalogQuery() },
    onPOSTModelRoutesDelete
  );

  // ---- /api/v1/model-grants ----

  const onGETModelGrants: RouteHandlerMethod = async (request, reply) => {
    const who = await actor(request);
    if (!requireAdmin(who, request, reply)) return reply;
    return handle(request, reply, async () => {
      const grants = await service.listGrants(who);
      return envelope(grants, request.query as QueryParams);
    });
  };
  app.get('/api/v1/model-grants', { preValidation: mapCatalogQuery() }, onGETModelGrants);

  const onPOSTModelGrants: RouteHandlerMethod = async (request, reply) => {
    const who = await actor(request);
    if (!requireAdmin(who, request, reply)) return reply;
    const body = parseBody(grantCreateSchema, request, reply);
    if (!body) return reply;
    return handle(request, reply, async () => {
      if (
        options.validateGrantSubject &&
        !(await options.validateGrantSubject(who, body.scope, body.subjectId))
      )
        throw new CatalogError('modelhub_invalid_request', 400, '请选择本企业的有效成员或团队');
      const grant = await service.createGrant(who, {
        modelCatalogId: body.modelCatalogId,
        scope: body.scope,
        subjectId: body.subjectId
      });
      return reply.code(201).send({ data: grant });
    });
  };
  app.post('/api/v1/model-grants', { preValidation: mapCatalogQuery() }, onPOSTModelGrants);

  const onPOSTModelGrantsDelete: RouteHandlerMethod = async (request, reply) => {
    const who = await actor(request);
    if (!requireAdmin(who, request, reply)) return reply;
    const id = requireQueryId(request, reply, 'id');
    if (!id) return reply;
    return handle(request, reply, async () => {
      await service.deleteGrant(who, id);
      return { data: { id, status: 'deleted' } };
    });
  };
  app.post(
    '/api/v1/model-grants/delete',
    { preValidation: mapCatalogQuery() },
    onPOSTModelGrantsDelete
  );

  // ---- Authorized model views ----

  const onGETModelsAvailable: RouteHandlerMethod = async (request, reply) => {
    const who = await actor(request);
    const query = request.query as QueryParams;
    const view =
      query['view'] === 'authoring' || query['view'] === 'execution' ? query['view'] : 'full';
    return handle(request, reply, async () => {
      const operation =
        query['operation'] === 'embedding' || query['operation'] === 'all'
          ? query['operation']
          : 'language';
      const rows = await service.listModelsForUser(who, view, operation);
      if (
        options.connected &&
        (view === 'execution' || (view === 'full' && operation === 'all')) &&
        operation !== 'embedding'
      )
        rows.push(...(await options.connected.list(who, operation)));
      return envelope<ModelView>(rows, query);
    });
  };
  app.get('/api/v1/models/available', { preValidation: mapCatalogQuery() }, onGETModelsAvailable);
  app.get('/api/self/v1/models', { preValidation: mapCatalogQuery() }, onGETModelsAvailable);

  const onGETModelCapabilities: RouteHandlerMethod = async (request, reply) => {
    const who = await actor(request);
    const query = request.query as QueryParams;
    return handle(request, reply, async () => ({
      data: await service.operationCapabilities(who, String(query['id'] ?? ''))
    }));
  };
  app.get(
    '/api/v1/models/capabilities',
    { preValidation: mapCatalogQuery() },
    onGETModelCapabilities
  );
  app.get(
    '/api/self/v1/models/capabilities',
    { preValidation: mapCatalogQuery() },
    onGETModelCapabilities
  );

  const onGETModelsDetail: RouteHandlerMethod = async (request, reply) => {
    const who = await actor(request);
    const query = request.query as QueryParams;
    const id = query['modelId'] ?? query['id'];
    if (!id) return invalidQuery(request, reply, 'modelId');
    return handle(request, reply, async () => {
      const model = await service.getAvailableModel(who, id);
      return { data: model };
    });
  };
  app.get('/api/v1/models/detail', { preValidation: mapCatalogQuery() }, onGETModelsDetail);
  app.get('/api/self/v1/models/detail', { preValidation: mapCatalogQuery() }, onGETModelsDetail);

  // Account default; legacy runtime preference routes below are compatibility aliases.
  const checking = new Map<string, ReturnType<typeof modelCheckResult>>();
  app.post('/api/v1/models/check', async (request, reply) => {
    const who = await actor(request);
    const body = request.body as { modelId?: unknown } | null;
    if (body?.modelId !== undefined && (typeof body.modelId !== 'string' || !body.modelId.trim()))
      return invalidBody(request, reply);
    reply.header('cache-control', 'private, no-store');
    return handle(request, reply, async () => {
      const defaults = options.connected
        ? await options.connected.defaultView(who)
        : await service.defaultPreferenceView(who);
      const identifier =
        typeof body?.modelId === 'string' ? body.modelId : defaults.effectiveModelId;
      if (!identifier) {
        const configured = defaults.defaultModelId && defaults.defaultModelId !== 'auto';
        return { ...defaults, status: configured ? 'unavailable' : 'empty' };
      }
      const check = options.checkModel;
      if (!check)
        return reply.code(503).send({
          error: { code: 'model_check_unavailable', message: '模型检查暂不可用，请重试。' }
        });
      const key = JSON.stringify([
        who.tenantId,
        who.userId,
        who.accountAuthentication ?? null,
        identifier
      ]);
      let pending = checking.get(key);
      if (!pending) {
        pending = modelCheckResult(() =>
          check(who, identifier, AbortSignal.timeout(30_000))
        ).finally(() => checking.delete(key));
        checking.set(key, pending);
      }
      return {
        ...defaults,
        checkedModelId: identifier,
        ...(await pending)
      };
    });
  });
  app.get('/api/self/v1/models/default', async (request, reply) => {
    const who = await actor(request);
    return handle(request, reply, () =>
      options.connected ? options.connected.defaultView(who) : service.defaultPreferenceView(who)
    );
  });
  app.post('/api/self/v1/models/default', async (request, reply) => {
    const who = await actor(request);
    const body = parseBody(preferenceUpdateSchema.omit({ modelScope: true }), request, reply);
    if (!body) return reply;
    return handle(request, reply, async () => {
      if (options.connected && body.defaultModelId.startsWith('connected/'))
        await options.connected.saveDefault(who, body.defaultModelId);
      else
        await service.savePreference(who, {
          defaultModelId: body.defaultModelId,
          modelScope: 'personal'
        });
      return options.connected
        ? options.connected.defaultView(who)
        : service.defaultPreferenceView(who);
    });
  });

  // ---- Runtime model preferences ----

  const onPOSTModelsPreferenceUpdate: RouteHandlerMethod = async (request, reply) => {
    const who = await actor(request);
    const body = parseBody(preferenceUpdateSchema, request, reply);
    if (!body) return reply;
    return handle(request, reply, async () => {
      const preference = await service.savePreference(who, {
        modelScope: body.modelScope,
        defaultModelId: body.defaultModelId,
        defaultModelName: body.defaultModelName ?? null
      });
      return { data: preference };
    });
  };
  app.post(
    '/api/v1/models/preference/update',
    { preValidation: mapCatalogQuery() },
    onPOSTModelsPreferenceUpdate
  );
  app.post(
    '/api/self/v1/runtime/model-preference/update',
    { preValidation: mapCatalogQuery() },
    onPOSTModelsPreferenceUpdate
  );

  const onGETModelsPreference: RouteHandlerMethod = async (request, reply) => {
    const who = await actor(request);
    const query = request.query as QueryParams;
    const modelScope = query['modelScope'] === 'tenant' ? 'tenant' : 'personal';
    return handle(request, reply, async () => {
      const preference = await service.getPreference(who, modelScope);
      return { data: preference };
    });
  };
  app.get('/api/v1/models/preference', { preValidation: mapCatalogQuery() }, onGETModelsPreference);
  app.get(
    '/api/self/v1/runtime/model-preference',
    { preValidation: mapCatalogQuery() },
    onGETModelsPreference
  );
}
