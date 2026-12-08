import { requestOwner } from './host.js';
import { captureExternalPublicationAuthority } from './plugin-resource-external.js';
import { sameOrigin } from './management-credentials.js';
import type { FastifyInstance, FastifyRequest } from 'fastify';
import { ZodError } from 'zod';
import {
  appStoreExternalPublicationInputSchema,
  appStoreExternalPublicationQuerySchema,
  appStoreOwnerSchema,
  appStoreBrowseQuerySchema,
  appStoreTargetQuerySchema,
  appStoreRevisionInputSchema,
  appStoreCommitInputSchema,
  appStorePlanInputSchema,
  appStoreConfigurationGraphInputSchema,
  appStoreControlInputSchema,
  appStoreIdParamsSchema,
  appStoreVersionParamsSchema,
  appStoreEmptyInputSchema,
  appStoreSessionSelectionInputSchema,
  appStoreInstallationQuerySchema,
  pluginResourceInstallationListQuerySchema,
  appStoreUsageQuerySchema,
  type AppStoreOwner,
  type AppStorePreparationTarget,
  type AppStorePlanInput
} from '@keeco/contracts';
import {
  AppStoreError,
  type ExternalPublicationService,
  type AppStoreManagementService
} from '@keeco/plugin-platform/resources';

export interface PluginResourceRequestPrincipal {
  owner: AppStoreOwner;
  authentication?: unknown;
}
/** Called after existing host/session authentication; headers and body never assert identity. */
export function resolvePluginResourcePrincipal(
  request: FastifyRequest
): PluginResourceRequestPrincipal | null {
  const owner = requestOwner(request);
  if (!owner) return null;
  return owner.kind === 'local-owner'
    ? { owner }
    : {
        owner,
        authentication:
          request.accountPrincipal?.authentication ??
          request.sessionPrincipal?.accountAuthentication
      };
}
export function registerPluginResourceRoutes(
  app: FastifyInstance,
  options: {
    service?: AppStoreManagementService | (() => AppStoreManagementService | undefined);
    external?: () => ExternalPublicationService | undefined;
    externalAuthority?: typeof captureExternalPublicationAuthority;
    /** Owner-private source that is manageable only through its installed Bundle. */
    calendarSource?: (owner: AppStoreOwner) => Promise<string | undefined>;
    /** Serving-host composition only; never resolves an arbitrary remote target. */
    preparationTarget?: (
      owner: AppStoreOwner,
      host: AppStorePlanInput['host']
    ) => Promise<AppStorePreparationTarget | null>;
    /** Trusted authentication adapter, not a browser-provided resolver. */
    principal?: (
      request: FastifyRequest
    ) => PluginResourceRequestPrincipal | null | Promise<PluginResourceRequestPrincipal | null>;
  }
) {
  const route = (
    method: 'GET' | 'POST',
    path: string,
    handler: (
      service: AppStoreManagementService,
      owner: AppStoreOwner,
      request: FastifyRequest
    ) => Promise<unknown>,
    browse: boolean | 'usage' | 'external-publications' | 'installation' | 'installations' = false,
    accepted = false
  ) => {
    app.route({
      method,
      url: `/api/v1/plugin-resources${path}`,
      ...(path === '/external-publications' && method === 'POST'
        ? { bodyLimit: 24 * 1024 * 1024 }
        : {}),
      handler: async (request, reply) => {
        try {
          const principal = await (options.principal ?? resolvePluginResourcePrincipal)(request);
          if (
            !principal ||
            !appStoreOwnerSchema.safeParse(principal.owner).success ||
            principal.owner.kind === 'enterprise'
          )
            throw new AppStoreError('app_store_unauthenticated');
          // Web account cookies require a same-origin write. Local-owner
          // requests retain the trusted host's existing allowed-origin gate.
          if (method === 'POST' && principal.owner.kind === 'account' && !sameOrigin(request))
            throw new AppStoreError('app_store_forbidden');
          const service =
            typeof options.service === 'function' ? options.service() : options.service;
          if (!service) throw new AppStoreError('app_store_unavailable');
          const query = (
            browse === 'external-publications'
              ? appStoreExternalPublicationQuerySchema.extend(appStoreTargetQuerySchema.shape)
              : browse === 'usage'
                ? appStoreUsageQuerySchema.extend(appStoreTargetQuerySchema.shape)
                : browse === 'installations'
                  ? pluginResourceInstallationListQuerySchema.extend(
                      appStoreTargetQuerySchema.shape
                    )
                  : browse === 'installation'
                    ? appStoreInstallationQuerySchema.extend(appStoreTargetQuerySchema.shape)
                    : browse
                      ? appStoreBrowseQuerySchema.extend(appStoreTargetQuerySchema.shape)
                      : appStoreTargetQuerySchema
          ).parse(request.query);
          const owner = await service.resolveOwner(principal, query.enterpriseId);
          const calendar = await options.calendarSource?.(owner);
          if (calendar) {
            const id = (request.params as { id?: string }).id;
            const body = request.body as Partial<AppStorePlanInput> | undefined;
            const excluded = (itemId: string | undefined) => {
              if (itemId === calendar) throw new AppStoreError('app_store_not_found');
            };
            if (path.startsWith('/items/:id') || path.startsWith('/management/items/:id'))
              excluded(id);
            const source = async (id: string) => {
              const detail = await service.installation(owner, id);
              excluded(detail.installation.itemId);
              detail.candidate?.graph.forEach((node) => excluded(node.itemId));
              detail.effective?.plan.graph.forEach((node) => excluded(node.itemId));
            };
            const plan = async (id: string) => {
              const value = await service.plan(owner, id);
              excluded(value.itemId);
              value.graph.forEach((node) => excluded(node.itemId));
            };
            if (id && path.startsWith('/installations/:id')) await source(id);
            if (id && path.startsWith('/plans/:id')) await plan(id);
            if (id && path.startsWith('/operations/:id')) {
              const op = await service.operation(owner, id);
              await source(op.installationId);
              if (op.planId) await plan(op.planId);
            }
            if ((path === '/configuration-graph' || path === '/plans') && body) {
              excluded(body.itemId);
              if (body.installationId) await source(body.installationId);
              if (Array.isArray(body.configuration))
                body.configuration.forEach((node) => excluded(node?.itemId));
            }
            if (path === '/installations')
              return (
                await service.listInstallations(
                  owner,
                  pluginResourceInstallationListQuerySchema
                    .extend(appStoreTargetQuerySchema.shape)
                    .parse(request.query).kind
                )
              ).filter((row) => row.itemId !== calendar);
            if (method === 'GET' && path === '/management/items')
              return (await service.managedItems(owner)).filter((row) => row.id !== calendar);
            if (path === '/updates')
              return {
                itemIds: (await service.updates(owner)).itemIds.filter((id) => id !== calendar)
              };
          }
          const result = await handler(service, owner, request);
          if (accepted) reply.code(202);
          return result;
        } catch (error) {
          const code =
            error instanceof ZodError
              ? 'app_store_invalid'
              : error instanceof AppStoreError
                ? error.code
                : 'app_store_unavailable';
          const status =
            code === 'app_store_invalid'
              ? 400
              : code === 'app_store_unauthenticated'
                ? 401
                : code === 'app_store_forbidden' || code === 'app_store_admission_denied'
                  ? 403
                  : code === 'app_store_not_found'
                    ? 404
                    : code === 'app_store_unavailable' || code === 'app_store_host_unavailable'
                      ? 503
                      : 409;
          return reply.code(status).send({ error: { code } });
        }
      }
    });
  };
  const external = () => {
    const service = options.external?.();
    if (!service) throw new AppStoreError('app_store_unavailable');
    return service;
  };
  route(
    'POST',
    '/external-publications',
    async (_s, owner, request) => {
      const input = appStoreExternalPublicationInputSchema.parse(request.body);
      const files = input.files.map((file) => {
        if (!/^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/.test(file.base64))
          throw new AppStoreError('app_store_invalid');
        const content = Buffer.from(file.base64, 'base64');
        if (content.toString('base64') !== file.base64)
          throw new AppStoreError('app_store_invalid');
        return { path: file.path, content };
      });
      const { actor, proof } = await (
        options.externalAuthority ?? captureExternalPublicationAuthority
      )(request, owner);
      return external().submit(
        actor,
        {
          files,
          components: input.components,
          visibility: input.visibility,
          ...(input.sourceId ? { sourceId: input.sourceId } : {}),
          ...(input.idempotencyKey ? { idempotencyKey: input.idempotencyKey } : {})
        },
        proof
      );
    },
    false,
    true
  );
  route(
    'GET',
    '/external-publications',
    async (_s, owner, request) => {
      const { after, limit } = appStoreExternalPublicationQuerySchema
        .extend(appStoreTargetQuerySchema.shape)
        .parse(request.query);
      return external().list(owner, { ...(after ? { after } : {}), limit });
    },
    'external-publications'
  );
  route('GET', '/external-publications/:id', async (_s, owner, request) =>
    external().detail(owner, id(request))
  );
  for (const action of ['retry', 'cancel', 'rescan', 'revoke'] as const)
    route('POST', `/external-publications/:id/${action}`, async (_s, owner, request) => {
      appStoreEmptyInputSchema.parse(request.body ?? {});
      const { proof } = await (options.externalAuthority ?? captureExternalPublicationAuthority)(
        request,
        owner
      );
      return external().control(owner, id(request), action, proof);
    });
  const id = (r: FastifyRequest) => appStoreIdParamsSchema.parse(r.params).id;
  route(
    'GET',
    '/items',
    async (s, o, r) => {
      const { enterpriseId: _, ...q } = appStoreBrowseQuerySchema
        .extend(appStoreTargetQuerySchema.shape)
        .parse(r.query);
      return s.browse(o, q);
    },
    true
  );
  route('GET', '/items/:id', async (s, o, r) => s.detail(o, id(r)));
  route('GET', '/management/items', async (s, o) => s.managedItems(o));
  route('GET', '/management/items/:id', async (s, o, r) => s.managementDetail(o, id(r)));
  route('GET', '/management/items/:id/versions/:versionId', async (s, o, r) => {
    const p = appStoreVersionParamsSchema.parse(r.params);
    return s.managedVersion(o, p.id, p.versionId);
  });
  route('POST', '/management/items/:id/withdraw', async (s, o, r) =>
    s.withdraw(o, id(r), appStoreRevisionInputSchema.parse(r.body).expectedRevision)
  );
  route('POST', '/management/items/:id/versions/:versionId/revoke', async (s, o, r) => {
    const p = appStoreVersionParamsSchema.parse(r.params);
    return s.revoke(
      o,
      p.id,
      p.versionId,
      appStoreRevisionInputSchema.parse(r.body).expectedRevision
    );
  });
  route('GET', '/updates', async (s, o) => s.updates(o));
  route(
    'GET',
    '/installations',
    async (s, o, r) =>
      s.listInstallations(
        o,
        pluginResourceInstallationListQuerySchema
          .extend(appStoreTargetQuerySchema.shape)
          .parse(r.query).kind
      ),
    'installations'
  );
  route(
    'GET',
    '/installations/:id/usage',
    async (s, o, r) => {
      const { enterpriseId: _, ...query } = r.query as Record<string, unknown>;
      return s.usage(o, id(r), query);
    },
    'usage'
  );
  route('GET', '/installations/:id/uninstall-impact', async (s, o, r) =>
    s.uninstallImpact(o, id(r))
  );
  route('POST', '/installations/:id/session-selection', async (s, o, r) => {
    const { maxSkills, allowAgent } = appStoreSessionSelectionInputSchema.parse(r.body);
    return s.sessionSelection(o, id(r), maxSkills, allowAgent);
  });
  route(
    'GET',
    '/installations/:id',
    async (s, o, r) => {
      const { enterpriseId: _, ...query } = r.query as Record<string, unknown>;
      const { maxSkills, allowAgent } = appStoreInstallationQuerySchema.parse(query);
      return s.installation(o, id(r), maxSkills, allowAgent);
    },
    'installation'
  );
  route('POST', '/configuration-graph', async (s, o, r) => {
    const input = appStoreConfigurationGraphInputSchema.parse(r.body);
    const target = await options.preparationTarget?.(o, input.host);
    const graph = await s.configurationGraph(o, input, target ?? undefined);
    const calendar = await options.calendarSource?.(o);
    if (calendar && graph.graph.some((node) => node.itemId === calendar))
      throw new AppStoreError('app_store_not_found');
    return graph;
  });
  route('POST', '/plans', async (s, o, r) => {
    const input = appStorePlanInputSchema.parse(r.body);
    const target = await options.preparationTarget?.(o, input.host);
    return s.createPlan(o, input, target ?? undefined, await options.calendarSource?.(o));
  });
  route('GET', '/plans/:id', async (s, o, r) => s.plan(o, id(r)));
  route('POST', '/plans/:id/commit', async (s, o, r) =>
    s.commit(o, id(r), appStoreCommitInputSchema.parse(r.body).idempotencyKey)
  );
  route('GET', '/operations/:id', async (s, o, r) => s.operation(o, id(r)));
  route('POST', '/operations/:id/retry', async (s, o, r) => {
    appStoreEmptyInputSchema.parse(r.body ?? {});
    return s.retry(o, id(r));
  });
  route('POST', '/installations/:id/control', async (s, o, r) =>
    s.control(o, id(r), appStoreControlInputSchema.parse(r.body))
  );
}
