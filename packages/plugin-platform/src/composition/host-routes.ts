import {
  RouteError,
  RouteReply,
  hostRouteInput,
  type HostRoute
} from '@keeco/contracts/host-route';
import type { Principal } from '@keeco/contracts';
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import type { CallSource } from '@keeco/harness/kernel';
import type { KernelRoutes } from '../kernel-routes.js';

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

async function answer<Ctx>(
  definition: HostRoute<Ctx>,
  mount: HostRouteMount<Ctx>,
  request: FastifyRequest,
  reply: FastifyReply,
  params: unknown = request.params
) {
  reply.header('cache-control', 'private, no-store');
  const refuse = (error: RouteError) =>
    reply.code(error.status).send(
      mount.refusal?.(error, request) ?? {
        error: { code: error.code, message: error.message, requestId: request.id }
      }
    );
  if (definition.sameOrigin && !sameOrigin(request))
    return refuse(
      mount.crossOrigin?.() ?? new RouteError(403, 'same_origin_required', '需要有效应用来源。')
    );
  let ctx: Ctx;
  try {
    ctx = await mount.context(request);
  } catch (error) {
    if (error instanceof RouteError) return refuse(error);
    throw error;
  }
  const input = hostRouteInput(definition, { params, query: request.query, body: request.body });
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
      handler: (request, reply) => answer(definition, mount, request, reply)
    });
  }
}

/** The path a request addresses, before its query. */
const pathOf = (url: string | undefined) => (url ?? '').split('?', 1)[0]!;

/**
 * Serves the routes that installed plugins hold right now. One constrained route covers them all,
 * so plugins come and go while the host listens and every other address keeps its answer.
 */
export function serveKernelRoutes(app: FastifyInstance, routes: KernelRoutes): void {
  app.addConstraintStrategy({
    name: 'kernelRoute',
    storage() {
      let handler: unknown = null;
      return {
        get: (matched: unknown) => (matched ? (handler as never) : null),
        set: (_matched: unknown, value: unknown) => {
          handler = value;
        }
      };
    },
    deriveConstraint: (request: { method?: string; url?: string }) =>
      routes.match(request.method ?? '', pathOf(request.url)) !== null
  } as never);
  app.route({
    method: ['GET', 'POST', 'PATCH', 'DELETE'],
    url: '/api/v1/*',
    constraints: { kernelRoute: true },
    handler: (request, reply) => {
      const matched = routes.match(request.method, pathOf(request.url));
      if (!matched) return reply.callNotFound();
      const closed = new AbortController();
      reply.raw.once('close', () => closed.abort());
      return answer<CallSource>(
        // A browser attaches the person's session by itself, so every change must come from this origin.
        matched.route.method === 'GET' ? matched.route : { ...matched.route, sameOrigin: true },
        {
          context: () => {
            const principal = (request as { keecoPrincipal?: Principal | null }).keecoPrincipal;
            if (principal?.kind !== 'account' && principal?.kind !== 'local-owner')
              throw new RouteError(401, 'authentication_required', '请先登录。');
            return { principal, origin: 'user', signal: closed.signal };
          },
          invalid: () => new RouteError(400, 'invalid_request', '请求内容无效。'),
          failure: (error) => {
            request.log.error({ err: error }, 'plugin route failed');
            return new RouteError(500, 'plugin_request_failed', '插件未能完成这次请求。');
          }
        },
        request,
        reply,
        matched.params
      );
    }
  });
  routes.connect({
    add({ method, path }) {
      if (app.hasRoute({ method, url: path }))
        throw new Error(`route ${method} ${path} belongs to the host`);
      return () => {};
    }
  });
}
