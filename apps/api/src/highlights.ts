/**
 * Highlights (重点) HTTP 入口 — design docs/plans/2026-10-11-highlights-design.md §9.
 *
 * Routes stay thin: validate → map errors → call the service. Actor identity
 * is always the authenticated human principal; no request body can carry or
 * influence it, and the dismiss/restore surface simply has no system
 * credential — the discovery streams call the service in-process only.
 */

import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { z } from 'zod';
import { createHighlightSchema, editHighlightSchema } from '@keeco/contracts';
import {
  HighlightsDiscovery,
  HighlightsError,
  type HighlightActor,
  type SqlHighlights
} from '@keeco/highlights';

const listQueryHttpSchema = z.object({
  origin: z.enum(['all', 'mine', 'system']).optional(),
  type: z
    .enum([
      'memory_change',
      'authorization',
      'decision',
      'observation',
      'quote',
      'file',
      'milestone'
    ])
    .optional(),
  projectId: z.string().min(1).max(128).optional(),
  q: z.string().max(200).optional(),
  includeDismissed: z.enum(['true', 'false']).optional(),
  status: z.enum(['active', 'dismissed', 'all']).optional(),
  hidden: z.enum(['visible', 'hidden', 'all']).optional(),
  limit: z.coerce.number().int().min(1).max(100).optional(),
  cursor: z.string().max(1000).optional()
});

export interface HighlightsRouteOptions {
  service: SqlHighlights;
  memoryScopes?: (request: FastifyRequest) => Promise<{ kind: string; id: string }[]>;
  discovery: HighlightsDiscovery | null;
  resolveActor: (request: FastifyRequest) => { tenantId: string; userId: string } | null;
}

export function registerHighlightsRoutes(
  app: FastifyInstance,
  options: HighlightsRouteOptions
): void {
  const { service, discovery, resolveActor } = options;

  const use =
    (work: (actor: HighlightActor, request: FastifyRequest) => Promise<unknown>) =>
    async (request: FastifyRequest, reply: FastifyReply) => {
      reply.header('cache-control', 'private, no-store');
      const principal = resolveActor(request);
      if (!principal)
        return reply
          .code(401)
          .send({ error: { code: 'authentication_required', message: '请先登录。' } });
      try {
        return await work(
          {
            tenantId: principal.tenantId,
            userId: principal.userId,
            ...(options.memoryScopes
              ? { readableMemoryScopes: await options.memoryScopes(request) }
              : {})
          },
          request
        );
      } catch (error) {
        if (error instanceof z.ZodError)
          return reply
            .code(400)
            .send({ error: { code: 'highlight_invalid', message: '请检查重点内容。' } });
        if (!(error instanceof HighlightsError)) throw error;
        const status =
          error.code === 'highlight_denied'
            ? 403
            : error.code === 'highlight_not_found'
              ? 404
              : error.code === 'highlight_conflict'
                ? 409
                : 400;
        const message =
          status === 403
            ? '当前没有此范围的权限。'
            : status === 404
              ? '这条重点不存在或不可见。'
              : status === 409
                ? '重点已发生变化，请刷新后重试。'
                : '请检查重点内容。';
        return reply.code(status).send({ error: { code: error.code, message } });
      }
    };

  /** HTTP query strings → the service's typed list query (booleans arrive as strings). */
  const toListQuery = (raw: unknown) => {
    const query = listQueryHttpSchema.parse(raw);
    return { ...query, includeDismissed: query.includeDismissed === 'true' || undefined };
  };

  app.post(
    '/api/v1/highlights',
    use((actor, request) => service.create(actor, createHighlightSchema.parse(request.body)))
  );

  app.get(
    '/api/v1/highlights',
    use((actor, request) => service.listPersonal(actor, toListQuery(request.query)))
  );

  app.get(
    '/api/v1/highlights/discovery-status',
    use(async (actor) => {
      if (!discovery) return { discovery: { memory: null, approvals: null, semantic: null } };
      const result = await discovery.status(undefined, actor.userId);
      return { discovery: result };
    })
  );

  const discoverySession = async (
    actor: HighlightActor,
    request: FastifyRequest,
    organize = false
  ) => {
    const id = z
      .string()
      .min(1)
      .parse((request.params as { sessionId: string }).sessionId);
    await service.listSession(actor, id, { limit: 1 });
    if (organize && !(await service.canOrganizeDiscovery(actor, id)))
      throw new HighlightsError('highlight_denied');
    return id;
  };
  app.get(
    '/api/v1/sessions/:sessionId/highlights/discovery',
    use(async (actor, request) => {
      const id = await discoverySession(actor, request);
      return {
        discovery: discovery
          ? await discovery.status(id)
          : { memory: null, approvals: null, semantic: null },
        canManage: !!discovery && (await service.canOrganizeDiscovery(actor, id))
      };
    })
  );
  app.post(
    '/api/v1/sessions/:sessionId/highlights/discovery/retry',
    use(async (actor, request) => {
      if (!discovery) throw new HighlightsError('highlight_invalid');
      await discovery.retry(await discoverySession(actor, request, true));
      return { ok: true };
    })
  );
  app.post(
    '/api/v1/sessions/:sessionId/highlights/discovery/configure',
    use(async (actor, request) => {
      if (!discovery) throw new HighlightsError('highlight_invalid');
      const id = await discoverySession(actor, request, true);
      const { enabled } = z.object({ enabled: z.boolean() }).parse(request.body);
      await discovery?.configure(id, enabled);
      return { ok: true };
    })
  );

  app.get(
    '/api/v1/sessions/:sessionId/highlights',
    use((actor, request) => {
      const sessionId = z
        .string()
        .min(1)
        .parse((request.params as { sessionId: string }).sessionId);
      return service.listSession(actor, sessionId, toListQuery(request.query));
    })
  );

  app.get(
    '/api/v1/sessions/:sessionId/highlights/count',
    use((actor, request) => {
      const sessionId = z
        .string()
        .min(1)
        .parse((request.params as { sessionId: string }).sessionId);
      return service.sessionCount(actor, sessionId);
    })
  );

  app.get(
    '/api/v1/projects/:projectId/highlights',
    use((actor, request) => {
      const projectId = z
        .string()
        .min(1)
        .parse((request.params as { projectId: string }).projectId);
      return service.listProject(actor, projectId, toListQuery(request.query));
    })
  );

  const idOf = (request: FastifyRequest): string =>
    z
      .string()
      .min(1)
      .parse((request.params as { id: string }).id);

  app.get(
    '/api/v1/highlights/:id',
    use(async (actor, request) => {
      // Missing and not-visible read identically: never an existence oracle.
      const view = await service.read(actor, idOf(request));
      if (!view) throw new HighlightsError('highlight_not_found');
      return view;
    })
  );

  app.patch(
    '/api/v1/highlights/:id',
    use((actor, request) =>
      service.edit(actor, idOf(request), editHighlightSchema.parse(request.body))
    )
  );

  const action = (path: string, work: (actor: HighlightActor, id: string) => Promise<unknown>) =>
    app.post(
      `/api/v1/highlights/:id/${path}`,
      use((actor, request) => work(actor, idOf(request)))
    );

  action('dismiss', (actor, id) => service.dismiss(actor, id));
  action('restore', (actor, id) => service.restore(actor, id));
  action('hide', (actor, id) => service.setHidden(actor, id, true));
  action('unhide', (actor, id) => service.setHidden(actor, id, false));
  action('pin', (actor, id) => service.setPinned(actor, id, true));
  action('unpin', (actor, id) => service.setPinned(actor, id, false));
  action('feature', (actor, id) => service.setFeatured(actor, id, true));
  action('unfeature', (actor, id) => service.setFeatured(actor, id, false));
}
