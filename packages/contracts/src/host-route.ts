import type { z } from 'zod';

export interface HostRouteInput<Params = unknown, Query = unknown, Body = unknown> {
  readonly params: Params;
  readonly query: Query;
  readonly body: Body;
  readonly signal?: AbortSignal;
}

/**
 * A route every host runs with the same handler. An HTTP host mounts it by
 * method and path; the mobile trusted host mounts it by bridge operation. The
 * host builds `Ctx` per request with its own identity and policy applied.
 */
export interface HostRoute<Ctx, Params = unknown, Query = unknown, Body = unknown> {
  readonly method: 'GET' | 'POST';
  readonly path: string;
  readonly operation: string;
  readonly capability?: string;
  /**
   * A browser must send the request from the host's own origin. An HTTP host
   * enforces it before the caller's context is built; the native bridge has no
   * cross-origin caller.
   */
  readonly sameOrigin?: true;
  /** The largest body an HTTP host accepts for this route, in bytes; the host's default otherwise. */
  readonly bodyLimit?: number;
  readonly params?: z.ZodType<Params>;
  readonly query?: z.ZodType<Query>;
  readonly body?: z.ZodType<Body>;
  handler(ctx: Ctx, input: HostRouteInput<Params, Query, Body>): Promise<unknown>;
}

/** A successful answer with a status other than 200. */
export class RouteReply {
  constructor(
    readonly status: number,
    readonly body: unknown
  ) {}
}

export class RouteError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    message: string
  ) {
    super(message);
    this.name = 'RouteError';
  }
}

/** The route's parsed input, or null when a part does not satisfy its schema. */
export function hostRouteInput<Params, Query, Body>(
  route: Pick<HostRoute<never, Params, Query, Body>, 'params' | 'query' | 'body'>,
  raw: { params?: unknown; query?: unknown; body?: unknown; signal?: AbortSignal }
): HostRouteInput<Params, Query, Body> | null {
  const part = <T>(schema: z.ZodType<T> | undefined, value: unknown) =>
    schema ? schema.safeParse(value) : { success: true as const, data: value as T };
  const params = part(route.params, raw.params);
  const query = part(route.query, raw.query);
  const body = part(route.body, raw.body);
  if (!params.success || !query.success || !body.success) return null;
  return {
    params: params.data,
    query: query.data,
    body: body.data,
    ...(raw.signal ? { signal: raw.signal } : {})
  };
}
