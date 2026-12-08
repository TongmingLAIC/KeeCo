import type { LanguageProtocol } from '@keeco/contracts/language-protocol';
import {
  registerArkConnectionRoutes,
  type ArkModelConnection
} from '@keeco/plugins/volcengine-ark/service';
import {
  handleCatalogRequest as handle,
  invalidBody,
  invalidQuery,
  parseBody,
  requireQueryId,
  sendCatalogError
} from './model-catalog-http.js';
import { enableProviderModels, enableProviderModelsSchema } from './enable-provider-models.js';
import { TTS_SPEECH_PROTOCOL } from './speech-models.js';
import { registerModelVideoManagementRoutes } from './model-video-management.js';
import { RouteError } from '@keeco/contracts/host-route';
import { mountHostRoutes, type HostRouteMount } from './host-routes.js';
import type { FastifyInstance, FastifyReply, FastifyRequest, RouteHandlerMethod } from 'fastify';
import type { ModelGraphStore } from './storage/model-graph-store.js';
import { protocolRouteGraphSchema } from '@keeco/model-gateway';
import type {
  CatalogActor,
  ModelCatalogService,
  ModelPublicationRevisionService,
  ModelView,
  RouteView
} from '@keeco/model-gateway';
import {
  CatalogError,
  authorizedModelRoutes,
  availableModelsRoute,
  managedModelCatalogRoutes,
  modelCheckRoute,
  modelDiscoveryPayload,
  modelListEnvelope,
  ownModelCatalogRoutes,
  type ModelCatalogRouteContext,
  type ModelCheckRouteContext,
  grantCreateSchema,
  modelRouteCreateSchema,
  modelRouteUpdateSchema,
  preferenceUpdateSchema,
  personalModelConnectionCheckSchema
} from '@keeco/model-gateway';

const graphBody = protocolRouteGraphSchema;

export interface ModelCatalogRouteOptions {
  service: ModelCatalogService;
  arkConnection?: ArkModelConnection;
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

type Compacted<T> = { [K in keyof T]?: Exclude<T[K], undefined> };
function compact<T extends object>(value: T): Compacted<T> {
  const out: Record<string, unknown> = {};
  for (const [key, entry] of Object.entries(value)) {
    if (entry !== undefined) out[key] = entry;
  }
  return out as Compacted<T>;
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

  const captureSourceAuthor = async (request: FastifyRequest, reply: FastifyReply) => {
    if (!options.sourceAuthor) return;
    try {
      const author = await options.sourceAuthor(request, await actor(request));
      if (author) sourceAuthors.set(request, author);
    } catch (error) {
      if (sendCatalogError(error, request, reply)) return reply;
      throw error;
    }
  };
  // Management authentication selects the resource actor before catalog writes.
  app.addHook('preHandler', async (request, reply) => {
    const path = request.url.split('?')[0]!;
    if (
      request.method === 'POST' &&
      /^\/api\/(?:v1\/(?:model-providers|models|model-routes)|self\/v1\/maas\/(?:providers|models))(?:\/(?:update|delete|routes))?$/.test(
        path
      )
    )
      return captureSourceAuthor(request, reply);
  });

  const fixedQueries = new Map<string, Record<string, string>>([
    ...ownModelCatalogRoutes.map((route) => [route.path, { scope: 'own' }] as const),
    ...managedModelCatalogRoutes.map((route) => [route.path, {}] as const),
    [availableModelsRoute.path, {}],
    ['/api/v1/models/available', {}]
  ]);
  // Runs before the source author is captured, so both see the mapped scope.
  app.addHook('preValidation', async (request, reply) => {
    const fixed = fixedQueries.get(request.routeOptions.url ?? '');
    if (fixed) return mapCatalogQuery(fixed)(request, reply);
  });
  const catalogMount: HostRouteMount<ModelCatalogRouteContext> = {
    async context(request) {
      const who = await actor(request);
      const connected = options.connected;
      return {
        actor: who,
        service,
        ...(connected
          ? {
              connected: {
                list: (operation) => connected.list(who, operation),
                defaultView: () => connected.defaultView(who),
                saveDefault: (identifier) => connected.saveDefault(who, identifier)
              }
            }
          : {})
      };
    },
    invalid: () =>
      new RouteError(400, 'modelhub_invalid_request', 'Request body failed validation'),
    failure(error) {
      if (error instanceof CatalogError)
        return new RouteError(error.httpStatus, error.code, error.message);
      throw error;
    }
  };
  mountHostRoutes(app, ownModelCatalogRoutes, catalogMount);
  mountHostRoutes(app, managedModelCatalogRoutes, catalogMount);
  mountHostRoutes(app, authorizedModelRoutes, catalogMount);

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

  const providerIntrospection =
    (kind: 'interfaces' | 'models' | 'usage'): RouteHandlerMethod =>
    async (request, reply) => {
      const who = await actor(request);
      if (who.managementScope === 'platform' && !requireAdmin(who, request, reply)) return reply;
      const id = requireQueryId(request, reply, 'id');
      if (!id) return reply;
      reply.header('cache-control', 'private, no-store');
      if (kind === 'interfaces')
        return handle(request, reply, async () => ({
          data: await service.providerInterfaces(who, id)
        }));
      const queryId = requireQueryId(request, reply, 'query');
      if (!queryId) return reply;
      return handle(request, reply, async () => ({
        data: await service.readProviderQuery(who, id, kind, queryId)
      }));
    };

  for (const kind of ['interfaces', 'models', 'usage'] as const) {
    const handler = providerIntrospection(kind);
    app.get(`/api/v1/model-providers/${kind}`, { preValidation: mapCatalogQuery() }, handler);
    app.get(
      `/api/self/v1/maas/providers/${kind}`,
      { preValidation: mapCatalogQuery({ scope: 'own' }) },
      handler
    );
  }

  registerArkConnectionRoutes(app, {
    ark: options.arkConnection,
    service,
    actor,
    addOwnScope: mapCatalogQuery({ scope: 'own' }),
    captureSourceAuthor,
    http: { handleCatalogRequest: handle, parseBody, requireQueryId }
  });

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
    return modelDiscoveryPayload(models, pageSizes);
  };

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
      return modelListEnvelope(grants, request.query as QueryParams);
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
  mountHostRoutes(app, [modelCheckRoute], {
    async context(request): Promise<ModelCheckRouteContext> {
      const who = await actor(request);
      const check = options.checkModel;
      return {
        caller: [who.tenantId, who.userId, who.accountAuthentication ?? null],
        defaults: () =>
          options.connected
            ? options.connected.defaultView(who)
            : service.defaultPreferenceView(who),
        checker: (identifier) => (check ? (signal) => check(who, identifier, signal) : null)
      };
    },
    invalid: () =>
      new RouteError(400, 'modelhub_invalid_request', 'Request body failed validation'),
    failure(error) {
      if (error instanceof CatalogError)
        return new RouteError(error.httpStatus, error.code, error.message);
      throw error;
    }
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
