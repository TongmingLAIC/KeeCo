import { cordisAgentItems, type CordisCatalogReader } from './cordis-plugin-views.js';
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import {
  AgentPlatformError,
  type AgentPluginView,
  type PluginCatalog
} from '@keeco/agent-platform';

/**
 * Agent plugin catalog REST surface (P12c batch 6 b-4a), ported from the
 * legacy Go `agent/transport/http/plugin_handler.go`:
 * - `GET /api/v1/plugins` — member-readable, all scopes by default;
 * - `GET /api/v1/plugins?scope=own` — own audience;
 * - `GET /api/self/v1/plugins` — thin legacy alias for the own audience.
 * The production adapter projects only active standard MCP installations with
 * an exact live approval and current-process resource ownership. Profiles
 * without that composed adapter still fail bounded with 503
 * plugin_catalog_unavailable. `limit` parses like legacy: non-numeric → 400
 * plugin_catalog_query_invalid; absent/0 = unbounded.
 */

export interface AgentPluginRouteOptions {
  catalog: PluginCatalog | null;
  cordis?: CordisCatalogReader;
  authorize: (
    actor: { tenantId: string; userId: string },
    permission: 'workspace.access' | 'usage.view_self'
  ) => Promise<boolean>;
  resolveActor: (
    request: FastifyRequest
  ) =>
    | { tenantId: string; userId: string; admin: boolean }
    | Promise<{ tenantId: string; userId: string; admin: boolean }>;
}

function fail(
  reply: FastifyReply,
  request: FastifyRequest,
  status: number,
  code: string,
  message: string
): FastifyReply {
  return reply.code(status).send({ error: { code, message, requestId: request.id } });
}

function toPluginView(view: AgentPluginView) {
  return {
    installationHandle: view.installationHandle,
    ...(view.installationScope ? { installationScope: view.installationScope } : {}),
    packageKey: view.packageKey,
    packageVersion: view.packageVersion,
    pluginKey: view.pluginKey,
    displayName: view.displayName,
    description: view.description,
    projectionDigest: view.projectionDigest,
    policyReceiptDigest: view.policyReceiptDigest,
    componentKey: view.componentKey,
    componentKind: view.componentKind,
    definitionRevisionDigest: view.definitionRevisionDigest,
    interfaceSchemaDigest: view.interfaceSchemaDigest,
    operations: [...view.operations],
    protocol: view.protocol
  };
}

export function registerAgentPluginRoutes(
  app: FastifyInstance,
  options: AgentPluginRouteOptions
): void {
  const { catalog, authorize, resolveActor } = options;

  const listPlugins = async (
    request: FastifyRequest,
    reply: FastifyReply,
    aliasScope?: 'own',
    mcpTools = false
  ) => {
    const who = await resolveActor(request);
    // Legacy order: the nil-port 503 fires before query parsing.
    if (!catalog && (mcpTools || !options.cordis)) {
      return fail(
        reply,
        request,
        503,
        'plugin_catalog_unavailable',
        'Plugin catalog is unavailable.'
      );
    }
    const query = request.query as Record<string, string | undefined>;
    const scope = aliasScope ?? query['scope'] ?? 'all';
    if (scope !== 'all' && scope !== 'own') {
      return fail(
        reply,
        request,
        400,
        'plugin_catalog_query_invalid',
        'Plugin catalog query is invalid.'
      );
    }
    if (!(await authorize(who, scope === 'all' ? 'workspace.access' : 'usage.view_self')))
      return fail(reply, request, 403, 'plugin_catalog_forbidden', 'Plugin catalog access denied.');
    let limit = 0;
    const raw = query['limit']?.trim();
    if (raw) {
      // Legacy strconv.Atoi: optional sign + digits only.
      if (!/^[+-]?\d+$/.test(raw)) {
        return fail(
          reply,
          request,
          400,
          'plugin_catalog_query_invalid',
          'Plugin catalog query is invalid.'
        );
      }
      limit = Number.parseInt(raw, 10);
    }
    if (options.cordis && (!Number.isSafeInteger(limit) || limit < 0))
      return fail(
        reply,
        request,
        400,
        'plugin_catalog_query_invalid',
        'Plugin catalog query is invalid.'
      );
    try {
      // The identity model has no workspace scopes yet; the audience carries
      // an empty scope list (documented deviation from the legacy principal
      // WorkspaceScope wiring).
      const views = catalog
        ? await catalog.listPlugins(
            {
              tenantId: who.tenantId,
              userId: who.userId,
              workspaceIds: [],
              includeAllScopes: scope === 'all'
            },
            options.cordis || mcpTools ? 0 : limit
          )
        : [];
      // MCP connections are tool capabilities, not another plugin category.
      // The catalog has already checked current installation ownership and approval.
      if (mcpTools) {
        const items = views.filter((view) => view.protocol === 'mcp').map(toPluginView);
        return reply.send({ data: limit > 0 ? items.slice(0, limit) : items });
      }
      if (options.cordis) {
        const items = cordisAgentItems(await options.cordis(who), views);
        return reply.send({ data: limit > 0 ? items.slice(0, limit) : items });
      }
      return reply.send({ data: views.map(toPluginView) });
    } catch (error) {
      if (error instanceof AgentPlatformError && error.code === 'plugin_catalog_query_invalid') {
        return fail(reply, request, 400, error.code, error.message);
      }
      if (error instanceof AgentPlatformError && error.code === 'plugin_catalog_unavailable') {
        return fail(reply, request, 503, error.code, error.message);
      }
      if (options.cordis)
        return fail(
          reply,
          request,
          503,
          'plugin_catalog_unavailable',
          'Cordis plugin catalog is unavailable.'
        );
      throw error;
    }
  };

  app.get('/api/v1/agents/mcp-tools', (request, reply) =>
    listPlugins(request, reply, undefined, true)
  );
  app.get('/api/v1/plugins', (request, reply) => listPlugins(request, reply));
  app.get('/api/self/v1/plugins', (request, reply) => listPlugins(request, reply, 'own'));
}
