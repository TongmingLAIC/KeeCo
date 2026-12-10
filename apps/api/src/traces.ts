import { createHash } from 'node:crypto';
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import type { Pool } from 'pg';
import { postgresEngine, type ObjectStore } from '@keeco/storage';
import {
  TraceStore,
  archiveDueTraces,
  decodeTraceArchive,
  type TraceListQuery
} from '@keeco/traces';

/**
 * Request-trace routes (追踪板块) over the hot table + archive ledger +
 * object-storage cold tier. Implements the imported frontend's contract:
 * list/statistics stay available across the hot→cold tier boundary (the
 * ledger keeps metadata, payloads fall back to object storage on detail),
 * so users never see migrated traces disappear.
 *
 * Scope honesty: keeco's gateway does not capture raw LLM payloads yet.
 * llm-context reports the legacy capture summary verbatim when the trace
 * was cold-archived from the legacy table (the envelope preserves
 * llm_capture_*), and an honest `unavailable` otherwise — never fabricated
 * payload rows.
 */

export interface TraceRouteOptions {
  readonly pool: Pool;
  readonly store: ObjectStore;
  readonly tenantId: string;
  readonly authorize: (
    user: { id: string; tenantId: string },
    permission: string
  ) => Promise<boolean>;
  /** null → archiving disabled (no object storage configured). */
  readonly archive: boolean;
  readonly hotRetentionDays: number;
}

function unauthenticated(request: FastifyRequest, reply: FastifyReply) {
  return reply.code(401).send({
    error: { code: 'E100002', message: 'Authentication required', requestId: request.id }
  });
}

function parsePage(query: Record<string, string | undefined>): { page: number; pageSize: number } {
  const page = Math.max(Number(query['page']) || 1, 1);
  const pageSize = Math.min(Math.max(Number(query['pageSize']) || 20, 1), 200);
  return { page, pageSize };
}

function parseDate(value: string | undefined): Date | undefined {
  if (!value) return undefined;
  const parsed = Date.parse(value);
  return Number.isNaN(parsed) ? undefined : new Date(parsed);
}

function listQuery(request: FastifyRequest): TraceListQuery {
  const query = request.query as Record<string, string | undefined>;
  const { page, pageSize } = parsePage(query);
  return {
    ...(query['requestId'] ? { requestId: query['requestId'] } : {}),
    ...(query['traceId'] ? { traceId: query['traceId'] } : {}),
    ...(query['search'] ? { search: query['search'] } : {}),
    ...(query['status'] ? { status: query['status'] } : {}),
    ...(query['callerType'] ? { callerType: query['callerType'] } : {}),
    ...(query['gatewayRevision'] ? { gatewayRevision: query['gatewayRevision'] } : {}),
    ...(query['gatewayInstance'] ? { gatewayInstance: query['gatewayInstance'] } : {}),
    ...(query['agentId'] ? { agentId: query['agentId'] } : {}),
    ...(query['model'] ? { model: query['model'] } : {}),
    ...(parseDate(query['from']) ? { from: parseDate(query['from']) } : {}),
    ...(parseDate(query['to']) ? { to: parseDate(query['to']) } : {}),
    page,
    pageSize
  };
}

const LLM_UNAVAILABLE = {
  status: 'unavailable',
  requestBytes: 0,
  responseBytes: 0,
  responseChunks: 0,
  error: ''
};

export function registerTraceRoutes(app: FastifyInstance, options: TraceRouteOptions): void {
  const store = new TraceStore(postgresEngine(options.pool, { detached: true }));
  const tenantTraces = {
    preHandler: async (request: FastifyRequest, reply: FastifyReply) => {
      const principal = request.sessionPrincipal;
      if (!principal) return unauthenticated(request, reply);
      if (!(await options.authorize(principal.user, 'usage.view_all'))) {
        return reply.code(403).send({
          error: { code: 'forbidden', message: '缺少查看企业用量的权限。' }
        });
      }
    }
  };

  app.get('/api/v1/usage/request-traces', tenantTraces, async (request, reply) => {
    const principal = request.sessionPrincipal;
    if (!principal) return unauthenticated(request, reply);
    return reply.send(await store.listTraces(principal.user.tenantId, listQuery(request)));
  });

  app.get('/api/v1/usage/request-traces/statistics', tenantTraces, async (request, reply) => {
    const principal = request.sessionPrincipal;
    if (!principal) return unauthenticated(request, reply);
    const query = request.query as Record<string, string | undefined>;
    const to = parseDate(query['to']) ?? new Date();
    const from = parseDate(query['from']) ?? new Date(to.getTime() - 30 * 86_400_000);
    const interval = query['interval'] === 'hour' ? 'hour' : 'day';
    return reply.send(
      await store.statistics(principal.user.tenantId, { from, to }, interval, listQuery(request))
    );
  });

  const detail =
    (scope: 'tenant' | 'self') => async (request: FastifyRequest, reply: FastifyReply) => {
      const principal = request.sessionPrincipal;
      if (!principal) return unauthenticated(request, reply);
      const query = request.query as Record<string, string | undefined>;
      const requestId = query['requestId'];
      if (!requestId) {
        return reply.code(400).send({
          error: {
            code: 'E100400',
            message: 'requestId is required',
            requestId: request.id
          }
        });
      }
      const trace = await store.getTrace(
        options.store,
        principal.user.tenantId,
        requestId,
        scope === 'self' ? principal.user.id : undefined
      );
      if (!trace) {
        return reply.code(404).send({
          error: { code: 'E100404', message: 'Request trace not found', requestId: request.id }
        });
      }
      return reply.send(trace);
    };
  app.get('/api/v1/usage/request-traces/detail', tenantTraces, detail('tenant'));
  app.get('/api/self/v1/usage/request-traces/detail', detail('self'));

  app.get('/api/v1/usage/request-traces/llm-context', tenantTraces, async (request, reply) => {
    const principal = request.sessionPrincipal;
    if (!principal) return unauthenticated(request, reply);
    const query = request.query as Record<string, string | undefined>;
    const requestId = query['requestId'];
    if (!requestId) {
      return reply.code(400).send({
        error: { code: 'E100400', message: 'requestId is required', requestId: request.id }
      });
    }
    // Only legacy cold-archived traces carry a real capture summary (keeco's
    // gateway captures no LLM payloads). Read the verified envelope and hand
    // back the preserved fields; anything else is an honest `unavailable`.
    const ledger = await options.pool.query<{ archive_key: string; sha256: string; bytes: number }>(
      `SELECT archive_key, sha256, bytes FROM trace_archive_ledger
        WHERE tenant_id = $1 AND request_id = $2 AND source = 'legacy'`,
      [principal.user.tenantId, requestId]
    );
    const entry = ledger.rows[0];
    let capture: Record<string, unknown> = { ...LLM_UNAVAILABLE };
    if (entry) {
      const body = await options.store.get(entry.archive_key);
      const intact =
        body !== null &&
        body.length === entry.bytes &&
        createHash('sha256').update(body).digest('hex') === entry.sha256;
      if (intact) {
        const trace = decodeTraceArchive<Record<string, unknown>>(body);
        capture = {
          status:
            typeof trace['llm_capture_status'] === 'string'
              ? trace['llm_capture_status']
              : 'unavailable',
          requestBytes: Number(trace['llm_request_bytes'] ?? 0),
          responseBytes: Number(trace['llm_response_bytes'] ?? 0),
          responseChunks: Number(trace['llm_response_chunks'] ?? 0),
          ...(trace['llm_capture_completed_at']
            ? { completedAt: new Date(String(trace['llm_capture_completed_at'])).toISOString() }
            : {}),
          error: ''
        };
      }
    }
    return reply.send({
      requestId,
      capture,
      data: [],
      pagination: { nextAfterId: 0, hasMore: false }
    });
  });

  app.post('/api/v1/usage/request-traces/archive', tenantTraces, async (request, reply) => {
    const principal = request.sessionPrincipal;
    if (!principal) return unauthenticated(request, reply);
    if (!options.archive) {
      return reply.code(409).send({
        error: {
          code: 'E100409',
          message: 'Trace archiving is not configured (traces.archive is null)',
          requestId: request.id
        }
      });
    }
    const body = (request.body ?? {}) as { apply?: boolean; batchLimit?: number };
    const report = await archiveDueTraces(
      {
        pool: options.pool,
        store: options.store,
        tenantId: principal.user.tenantId,
        hotRetentionDays: options.hotRetentionDays,
        ...(typeof body['batchLimit'] === 'number' && body['batchLimit'] > 0
          ? { batchLimit: Math.min(body['batchLimit'], 5000) }
          : {})
      },
      { apply: body['apply'] !== false }
    );
    return reply.send(report);
  });
}
