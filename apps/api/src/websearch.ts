import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import {
  WebSearchError,
  type WebSearchActor,
  type WebSearchService
} from '@keeco/plugins/websearch';

export interface WebSearchRoutesOptions {
  service: WebSearchService;
  /** Composition root authenticates the actual session/gateway credential; no request actor fields. */
  resolveActor(
    request: FastifyRequest,
    profile: 'session' | 'gateway'
  ): Promise<WebSearchActor | null>;
}
const STATUS = {
  authentication_error: 401,
  invalid_request: 400,
  policy_denied: 403,
  rate_limited: 429,
  semantic_violation: 403,
  dlp_violation: 403,
  upstream_error: 502,
  unavailable: 503,
  cancelled: 499,
  deadline_exceeded: 504,
  queue_full: 503
} as const;
function failure(reply: FastifyReply, error: unknown): FastifyReply {
  const failure = error instanceof WebSearchError ? error : new WebSearchError('unavailable');
  return reply.code(STATUS[failure.code]).send({
    error: {
      code: failure.code,
      message:
        failure.code === 'upstream_error' && failure.message === failure.code
          ? 'upstream request failed'
          : failure.message
    }
  });
}
/** Self and gateway search paths; bootstrap owns registration and authentication adapters. */
export function registerWebSearchRoutes(
  app: FastifyInstance,
  options: WebSearchRoutesOptions
): void {
  const routeOptions = (
    profile: 'session' | 'gateway',
    action: (actor: WebSearchActor, body: unknown, signal: AbortSignal) => Promise<unknown>
  ) => ({
    bodyLimit: 64 * 1024,
    errorHandler: (
      error: Error & { statusCode?: number },
      _request: FastifyRequest,
      reply: FastifyReply
    ) =>
      failure(
        reply,
        new WebSearchError(
          error.statusCode === 400 || error.statusCode === 413 || error.statusCode === 415
            ? 'invalid_request'
            : 'unavailable'
        )
      ),
    handler: async (request: FastifyRequest, reply: FastifyReply) => {
      const controller = new AbortController();
      const abort = (): void => {
        controller.abort();
      };
      const disconnected = (): void => {
        if (!reply.raw.writableEnded) abort();
      };
      request.raw.once('aborted', abort);
      reply.raw.once('close', disconnected);
      try {
        const actor = await options.resolveActor(request, profile);
        if (!actor) throw new WebSearchError('authentication_error');
        const result = await action(actor, request.body, controller.signal);
        return reply.header('cache-control', 'no-store').send(result);
      } catch (error) {
        return failure(reply, error);
      } finally {
        request.raw.removeListener('aborted', abort);
        reply.raw.removeListener('close', disconnected);
      }
    }
  });
  const { service } = options;
  // The domain schema checks unknown wire fields before using these typed inputs.
  app.route({
    method: 'POST',
    url: '/api/self/v1/websearch/search',
    ...routeOptions('session', (actor, body, signal) =>
      service.search(actor, body as Parameters<WebSearchService['search']>[1], signal)
    )
  });
  app.route({
    method: 'POST',
    url: '/api/self/v1/websearch/fetch',
    ...routeOptions('session', (actor, body, signal) =>
      service.fetch(actor, body as Parameters<WebSearchService['fetch']>[1], signal)
    )
  });
  app.route({
    method: 'POST',
    url: '/api/gateway/v1/websearch/search',
    ...routeOptions('gateway', (actor, body, signal) =>
      service.search(actor, body as Parameters<WebSearchService['search']>[1], signal)
    )
  });
  app.route({
    method: 'POST',
    url: '/api/gateway/v1/websearch/fetch',
    ...routeOptions('gateway', (actor, body, signal) =>
      service.fetch(actor, body as Parameters<WebSearchService['fetch']>[1], signal)
    )
  });
}
