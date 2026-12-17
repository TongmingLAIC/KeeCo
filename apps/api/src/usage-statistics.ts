import type { ModelUsageHistoryQuery } from '@keeco/contracts/model-usage';
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { billingPeriod } from '@keeco/usage';
import { allocateUsageCents } from './usage-breakdown.js';
import { currencyTotals, toTotals, type CurrencyRow } from './usage-statistics-projection.js';
import type {
  UsageStatisticsStore,
  UsageStatisticsFilter,
  UsageGroup
} from './storage/usage-statistics-store.js';
const SECTIONS = new Set([
  'totals',
  'trend_basic',
  'by_user',
  'by_model',
  'by_provider',
  'by_status',
  'by_operation',
  'by_agent',
  'by_instance',
  'by_application',
  'by_team',
  'by_api_key'
]);

const PLATFORM_SECTIONS = new Set([
  'totals',
  'trend_basic',
  'by_tenant',
  'by_model',
  'by_provider',
  'by_api_key'
]);

interface Range {
  readonly from: Date;
  readonly to: Date;
}

function parseRange(
  request: FastifyRequest,
  cycleDay: number
): {
  range: Range;
  interval: string;
  billingPeriod: ReturnType<typeof billingPeriod> & { cycleDay: number };
} {
  const query = request.query as Record<string, string | undefined>;
  const currentBillingPeriod = { cycleDay, ...billingPeriod(new Date(), cycleDay) };
  const interval =
    query['interval'] === 'hour' || query['interval'] === 'month' ? query['interval'] : 'day';
  if (query['period'] === 'billing') {
    const period = billingPeriod(new Date(), cycleDay);
    return {
      range: { from: new Date(period.start), to: new Date(period.end) },
      interval: 'day',
      billingPeriod: {
        cycleDay,
        ...period
      }
    };
  }
  const month = query['month'];
  if (month && /^\d{4}-(0[1-9]|1[0-2])$/.test(month)) {
    const start = new Date(`${month}-01T00:00:00+08:00`);
    const end = new Date(
      Date.UTC(Number(month.slice(0, 4)), Number(month.slice(5)), 1) - 8 * 3_600_000
    );
    return { range: { from: start, to: end }, interval, billingPeriod: currentBillingPeriod };
  }
  let from: Date | null = null;
  let to: Date | null = null;
  if (query['from']) {
    const parsed = Date.parse(query['from']);
    if (!Number.isNaN(parsed)) from = new Date(parsed);
  }
  if (query['to']) {
    const parsed = Date.parse(query['to']);
    if (!Number.isNaN(parsed)) to = new Date(parsed);
  }
  if (!from) {
    const days = Math.min(Math.max(Number(query['days'] ?? '30') || 30, 1), 366);
    from = new Date(Date.now() - days * 86_400_000);
  }
  if (!to) to = new Date();
  return { range: { from, to }, interval, billingPeriod: currentBillingPeriod };
}

export interface UsageStatisticsOptions {
  store: UsageStatisticsStore;
  resolveActor(request: FastifyRequest): { id: string; tenantId: string } | null;
  authorize(actor: { id: string; tenantId: string }, permission: string): Promise<boolean>;
  authorizePlatform(userId: string): Promise<boolean>;
}
export function registerUsageStatisticsRoutes(
  app: FastifyInstance,
  options: UsageStatisticsOptions
): void {
  const handler =
    (scope: 'platform' | 'tenant' | 'self') =>
    async (request: FastifyRequest, reply: FastifyReply) => {
      const actor = options.resolveActor(request);
      if (!actor)
        return reply.code(401).send({
          error: { code: 'E100002', message: 'Authentication required', requestId: request.id }
        });
      const platform = scope === 'platform';
      const allowed = platform
        ? actor.tenantId === '' && (await options.authorizePlatform(actor.id))
        : await options.authorize(actor, scope === 'self' ? 'usage.view_self' : 'usage.view_all');
      if (!allowed)
        return reply
          .code(403)
          .send({ error: { code: 'forbidden', message: 'Usage permission required' } });
      const query = request.query as Record<string, string | undefined>;
      if (platform && (query.teamId || query.userId || query.accountId || query.period))
        return reply.code(400).send({ error: { code: 'unsupported_platform_filter' } });
      const platformTenantId =
        platform && query.tenantId !== undefined ? query.tenantId.trim() : undefined;
      if (platformTenantId !== undefined && (!platformTenantId || platformTenantId.length > 64))
        return reply.code(400).send({ error: { code: 'invalid_platform_tenant' } });
      if (query.month !== undefined && !/^\d{4}-(0[1-9]|1[0-2])$/.test(query.month))
        return reply.code(400).send({ error: { code: 'invalid_month' } });
      const wanted = new Set(
        (query.sections ?? 'totals')
          .split(',')
          .map((s) => s.trim())
          .filter((s) => (platform ? PLATFORM_SECTIONS : SECTIONS).has(s))
      );
      if (!wanted.size) wanted.add('totals');
      return options.store.snapshot(
        async (view) => {
          const cycleDay = platform ? null : await view.cycleDay(actor.tenantId);
          const { range, interval, billingPeriod } = parseRange(request, cycleDay ?? 1);
          const filter: UsageStatisticsFilter = {
            tenantId: platform ? (platformTenantId ?? null) : actor.tenantId,
            from: range.from.toISOString(),
            to: range.to.toISOString()
          };
          if (scope === 'self') {
            const self = await view.selfFilter(actor.tenantId, actor.id);
            if (!self)
              return reply.code(403).send({ error: { code: 'account_authentication_required' } });
            Object.assign(filter, self);
          } else if (query.accountId) filter.accountId = query.accountId;
          else if (query.userId) filter.userId = query.userId;
          if (query.teamId) filter.teamId = query.teamId;
          const member =
            scope === 'self' && cycleDay !== null
              ? { tenantId: actor.tenantId, userId: actor.id, period: billingPeriod.key }
              : undefined;
          const data = await view.read(filter, wanted, interval, platform, member);
          const response: Record<string, unknown> = {
            scope,
            ...(filter.tenantId !== null ? { tenantId: filter.tenantId } : {}),
            ...(scope === 'self' ? { userId: actor.id } : {}),
            from: filter.from,
            to: filter.to,
            ...(!platform && billingPeriod ? { billingPeriod } : {})
          };
          if (wanted.has('totals')) response.totals = currencyTotals(data.totals);
          function currencyGroups(rows: UsageGroup[], dimension?: string) {
            const groups = new Map<string, { label: string; rows: CurrencyRow[] }>();
            for (const row of rows) {
              const group = groups.get(row.id) ?? { label: row.label, rows: [] };
              group.rows.push({ ...row, currency: row.currency ?? null });
              groups.set(row.id, group);
            }
            return Array.from(groups, ([id, g]) => ({
              id,
              label: g.label,
              ...(platform && dimension === 'tenant'
                ? { activeUserCount: data.tenantActiveUsers.get(id) ?? 0 }
                : {}),
              ...currencyTotals(g.rows)
            }));
          }
          const key = (dimension: string) =>
            'by' +
            dimension
              .split('_')
              .map((s) => s[0]!.toUpperCase() + s.slice(1))
              .join('');
          for (const [dimension, rows] of Object.entries(data.currencies))
            response[key(dimension)] = currencyGroups(rows, dimension);
          for (const [dimension, rows] of Object.entries(data.breakdowns)) {
            const cents =
              dimension === 'model' || dimension === 'agent' ? allocateUsageCents(rows) : undefined;
            response[key(dimension)] = rows.map((row, i) => ({
              id: row.id,
              label: row.label,
              ...toTotals(row, [], cents?.[i])
            }));
          }
          if (wanted.has('trend_basic')) {
            const cents = allocateUsageCents(data.trend);
            const currencies = new Map(
              currencyGroups(data.trendCurrencies).map((row) => [row.id, row.costByCurrency])
            );
            response.trend = data.trend.map((row, i) => ({
              bucket: row.bucket,
              ...toTotals(row, currencies.get(row.bucket) ?? [], cents[i]),
              successCount: row.success_count,
              failureCount: row.failure_count,
              activeUserCount: row.active_user_count,
              latencyP50Ms: row.latency_p50_ms,
              latencyP95Ms: row.latency_p95_ms
            }));
          }
          if (wanted.has('by_user')) response.activeUserCount = data.activeUsers;
          const { evidence, delivery } = data;
          const now = new Date();
          const age = (value: Date) =>
            Math.max(0, Math.floor((now.getTime() - value.getTime()) / 1000));
          response.meta = {
            generatedAt: now.toISOString(),
            dataFreshnessSeconds: evidence.last ? age(evidence.last) : null,
            sourceLagSeconds: delivery.oldest ? age(delivery.oldest) : 0,
            isRecalculating: false,
            hasMissingEvents: delivery.pending > 0,
            pendingDeliveryEvents: delivery.pending,
            failedDeliveryEvents: delivery.failed,
            unpricedRequestCount: evidence.unpriced,
            unconvertedRequestCount: evidence.unconverted,
            missingUsageRequestCount: evidence.missing_usage,
            ...(evidence.successful
              ? { lastSuccessfulEventAt: evidence.successful.toISOString() }
              : {}),
            healthStatus:
              evidence.unpriced ||
              evidence.unconverted ||
              evidence.missing_usage ||
              delivery.pending
                ? 'degraded'
                : 'healthy'
          };
          if (member) response.memberQuota = data.memberQuota;
          return reply.send(response);
        },
        platform ? null : actor.tenantId
      );
    };
  app.get<{ Querystring: ModelUsageHistoryQuery }>(
    '/api/self/v1/usage/history',
    {
      schema: {
        querystring: {
          type: 'object',
          properties: {
            provider: { type: 'string', maxLength: 1024 },
            model: { type: 'string', maxLength: 1024 },
            before: { type: 'string', format: 'date-time', maxLength: 40 },
            beforeId: { type: 'string', minLength: 1, maxLength: 256 }
          },
          dependencies: { before: ['beforeId'], beforeId: ['before'] }
        }
      }
    },
    async (request, reply) => {
      const actor = options.resolveActor(request);
      if (!actor) return reply.code(401).send({ error: { code: 'authentication_required' } });
      if (!(await options.authorize(actor, 'usage.view_self')))
        return reply.code(403).send({ error: { code: 'forbidden' } });
      reply.header('cache-control', 'private, no-store');
      return options.store.snapshot(async (view) => {
        const subject = await view.selfFilter(actor.tenantId, actor.id);
        if (!subject)
          return reply.code(403).send({ error: { code: 'account_authentication_required' } });
        return view.history(actor.tenantId, subject, request.query);
      }, actor.tenantId);
    }
  );
  app.get('/api/center/v1/usage/statistics', handler('platform'));
  app.get('/api/v1/usage/statistics', handler('tenant'));
  app.get('/api/self/v1/usage/statistics', handler('self'));
}
