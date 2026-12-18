import { cordisSessionItems, type CordisCatalogReader } from './cordis-plugin-views.js';
import type { PluginCatalog } from '@keeco/plugins/agents';
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import {
  sessionCatalogQuery,
  sessionPluginSelectionSchema,
  type SessionPluginSelection
} from '@keeco/contracts';
import { z } from 'zod';

export interface SessionPluginRouteOptions {
  catalog: PluginCatalog | null;
  search?: import('./session-catalog.js').SessionCatalogSearch;
  cordis?: CordisCatalogReader;
  workspaceId: string;
  compose?: (
    actor: { tenantId: string; userId: string },
    plugins: SessionPluginSelection[]
  ) => Promise<unknown>;
  resolveActor: (
    request: FastifyRequest
  ) =>
    | { tenantId: string; userId: string }
    | null
    | Promise<{ tenantId: string; userId: string } | null>;
}

/**
 * Product plugin catalog for entry-plan composition. The canonical endpoint
 * follows the unified `/api/v1` convention; the runtime path is a thin alias
 * retained for the unchanged frontend.
 */
export function registerSessionPluginRoutes(
  app: FastifyInstance,
  options: SessionPluginRouteOptions
): void {
  const list = async (request: FastifyRequest, reply: FastifyReply) => {
    const actor = await options.resolveActor(request);
    if (!actor) {
      return reply.code(401).send({
        error: {
          code: 'authentication_required',
          message: 'Authentication is required.',
          requestId: request.id
        }
      });
    }
    if (!options.cordis) {
      return reply.code(503).send({
        error: {
          code: 'session_plugin_catalog_unavailable',
          message: 'Cordis plugin catalog is unavailable.',
          requestId: request.id
        }
      });
    }
    try {
      const documents = await options.cordis(actor);
      const views =
        options.catalog && documents.some((document) => document.context.admission === undefined)
          ? await options.catalog.listPlugins(
              {
                tenantId: actor.tenantId,
                userId: actor.userId,
                workspaceIds: [options.workspaceId],
                includeAllScopes: false
              },
              200
            )
          : [];
      const items = cordisSessionItems(documents, views);
      return reply.send({ items });
    } catch {
      // A failed live binding/approval lookup is not an empty catalog. The
      // chooser must retry instead of telling the user no plugins exist.
      return reply.code(503).send({
        error: {
          code: 'session_plugin_catalog_unavailable',
          message: 'Cordis plugin catalog is unavailable.',
          requestId: request.id
        }
      });
    }
  };

  app.post('/api/v1/session-catalog/search', async (request, reply) => {
    const actor = await options.resolveActor(request);
    if (!actor) return reply.code(401).send({ error: { code: 'authentication_required' } });
    const parsed = sessionCatalogQuery.safeParse(request.body ?? {});
    if (!parsed.success) return reply.code(400).send({ error: { code: 'invalid_catalog_query' } });
    if (!options.search) return reply.code(503).send({ error: { code: 'catalog_unavailable' } });
    const principal = request.sessionPrincipal;
    const authentication = principal?.accountAuthentication;
    if (
      authentication &&
      (principal.user.id !== actor.userId ||
        principal.user.tenantId !== actor.tenantId ||
        principal.accountId !== authentication.accountId)
    )
      return reply.code(403).send({ error: { code: 'catalog_access_denied' } });
    try {
      return await options.search(
        authentication ? { ...actor, authentication } : actor,
        parsed.data
      );
    } catch (error) {
      if (error instanceof Error && error.message === 'catalog_access_denied')
        return reply.code(403).send({ error: { code: 'catalog_access_denied' } });
      throw error;
    }
  });
  app.get('/api/v1/session-plugins', list);
  app.post('/api/v1/session-plugins/compose', async (request, reply) => {
    const actor = await options.resolveActor(request);
    if (!actor)
      return reply
        .code(401)
        .send({ error: { code: 'authentication_required', message: '请先登录。' } });
    if (!options.compose)
      return reply.code(503).send({
        error: { code: 'session_composition_unavailable', message: '会话插件组合暂不可用。' }
      });
    const parsed = z
      .strictObject({ plugins: z.array(sessionPluginSelectionSchema).max(32) })
      .safeParse(request.body);
    if (!parsed.success)
      return reply.code(400).send({
        error: { code: 'session_composition_invalid', message: '请检查插件组合的配置。' }
      });
    try {
      return reply.send(await options.compose(actor, parsed.data.plugins));
    } catch (error) {
      return reply.code(422).send({
        error: {
          code: 'session_composition_invalid',
          message: error instanceof Error ? error.message : '插件组合的配置或依赖不可用。'
        }
      });
    }
  });
  app.get('/api/v1/collaboration-plugins', list);
  app.get('/api/runtime/v1/collaboration-plugins', list);
}
