import {
  RouteError,
  RouteReply,
  hostRouteInput,
  type HostRoute
} from '@keeco/contracts/host-route';
import type { FastifyInstance, FastifyRequest } from 'fastify';

export interface HostRouteMount<Ctx> {
  bodyLimit?(route: HostRoute<Ctx>): number | undefined;
  /** The caller's context; a thrown RouteError is the refusal the caller sees. */
  context(request: FastifyRequest): Ctx | Promise<Ctx>;
  /** The refusal for input that does not satisfy the route's schemas. */
  invalid(): RouteError;
  /** The refusal for a failure the handler did not name. */
  failure(error: unknown): RouteError;
  /** The refusal for a `sameOrigin` route called from another origin. */
  crossOrigin?(): RouteError;
  /** The refusal body; by default the envelope that carries the request id. */
  refusal?(error: RouteError, request: FastifyRequest): unknown;
}

function sameOrigin(request: FastifyRequest): boolean {
  try {
    return (
      Boolean(request.headers.origin) &&
      new URL(request.headers.origin!).origin ===
        new URL(`${request.protocol}://${request.host}`).origin
    );
  } catch {
    // An invalid origin cannot authorize a cookie-authenticated mutation.
    return false;
  }
}

/** Mounts shared route definitions on this HTTP host. */
export function mountHostRoutes<Ctx>(
  app: FastifyInstance,
  definitions: readonly HostRoute<Ctx>[],
  mount: HostRouteMount<Ctx>
): void {
  for (const definition of definitions) {
    const bodyLimit = mount.bodyLimit?.(definition);
    app.route({
      method: definition.method,
      url: definition.path,
      ...(bodyLimit === undefined ? {} : { bodyLimit }),
      handler: async (request, reply) => {
        reply.header('cache-control', 'private, no-store');
        const refuse = (error: RouteError) =>
          reply.code(error.status).send(
            mount.refusal?.(error, request) ?? {
              error: { code: error.code, message: error.message, requestId: request.id }
            }
          );
        if (definition.sameOrigin && !sameOrigin(request))
          return refuse(
            mount.crossOrigin?.() ??
              new RouteError(403, 'same_origin_required', '需要有效应用来源。')
          );
        let ctx: Ctx;
        try {
          ctx = await mount.context(request);
        } catch (error) {
          if (error instanceof RouteError) return refuse(error);
          throw error;
        }
        const input = hostRouteInput(definition, {
          params: request.params,
          query: request.query,
          body: request.body
        });
        if (!input) return refuse(mount.invalid());
        try {
          const result = await definition.handler(ctx, input);
          return result instanceof RouteReply
            ? reply.code(result.status).send(result.body)
            : reply.send(result);
        } catch (error) {
          return refuse(error instanceof RouteError ? error : mount.failure(error));
        }
      }
    });
  }
}
