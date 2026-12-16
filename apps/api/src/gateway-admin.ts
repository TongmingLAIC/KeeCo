import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import type { UsageEventRecord, UsageRange, UsageStore } from '@keeco/usage';

export interface GatewayAdminActor {
  readonly tenantId: string;
  readonly userId: string;
  readonly admin: boolean;
}

export interface GatewayAdminRouteOptions {
  usage: UsageStore;
  /** Same session-derived resolution as the model catalog routes. */
  resolveActor: (request: FastifyRequest) => GatewayAdminActor | Promise<GatewayAdminActor>;
}

interface QueryParams {
  current?: string;
  pageSize?: string;
  from?: string;
  to?: string;
  id?: string;
  [key: string]: string | undefined;
}

function envelope<T>(
  rows: T[],
  query: QueryParams
): { data: T[] } | { data: T[]; pagination: unknown } {
  if (query['current'] === undefined && query['pageSize'] === undefined) return { data: rows };
  const current = Math.max(Number(query['current'] ?? 1) || 1, 1);
  const pageSize = Math.min(Math.max(Number(query['pageSize'] ?? 20) || 20, 1), 200);
  const start = (current - 1) * pageSize;
  return {
    data: rows.slice(start, start + pageSize),
    pagination: { current, pageSize, total: rows.length }
  };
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

function requireAdmin(
  actor: GatewayAdminActor,
  request: FastifyRequest,
  reply: FastifyReply
): boolean {
  if (actor.admin) return true;
  fail(reply, request, 403, 'gateway_unauthorized', 'Tenant admin scope required');
  return false;
}

/** JSON-safe usage event: bigint micro-units become decimal strings. */
function serializeEvent(event: UsageEventRecord): Record<string, unknown> {
  return {
    ...event,
    costMicros: event.costMicros === null ? null : event.costMicros.toString()
  };
}

function parseRange(request: FastifyRequest, reply: FastifyReply): UsageRange | null {
  const query = request.query as QueryParams;
  const range: { from?: string; to?: string } = {};
  for (const key of ['from', 'to'] as const) {
    const value = query[key];
    if (value === undefined) continue;
    if (Number.isNaN(Date.parse(value))) {
      fail(reply, request, 400, 'gateway_invalid_request', `Invalid ISO timestamp: ${key}`);
      return null;
    }
    range[key] = new Date(value).toISOString();
  }
  return range;
}

export function registerGatewayAdminRoutes(
  app: FastifyInstance,
  options: GatewayAdminRouteOptions
): void {
  const { usage, resolveActor } = options;

  // ---- /api/v1/usage (tenant admin, read-only ledger) ----

  app.get('/api/v1/usage/events', async (request, reply) => {
    const who = await resolveActor(request);
    if (!requireAdmin(who, request, reply)) return reply;
    const range = parseRange(request, reply);
    if (!range) return reply;
    const rows = await usage.list(who.tenantId, range);
    return envelope(rows.map(serializeEvent), request.query as QueryParams);
  });

  app.get('/api/v1/usage/totals', async (request, reply) => {
    const who = await resolveActor(request);
    if (!requireAdmin(who, request, reply)) return reply;
    const range = parseRange(request, reply);
    if (!range) return reply;
    return { data: await usage.totals(who.tenantId, range) };
  });
}
