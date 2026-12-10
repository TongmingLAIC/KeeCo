import { updateTenantQuota, tenantQuotaView as tenantView } from './tenant-quota-service.js';
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import type { MonthlyQuotaAdminStore } from './storage/monthly-quota-admin-store.js';
import type { BudgetRow as QueryResultRow } from '@keeco/usage';
import { newEntityId } from '@keeco/ids';
import { billingPeriod, decimalToPicos, formatPicos, MonthlyBudgetError } from '@keeco/usage';
import type { ManagementAuthorization } from './storage/management-authorization.js';

type Actor = { tenantId: string; userId: string };
const fail = () => {
  throw new MonthlyBudgetError('invalid_quota', 400);
};
const integer = (value: unknown): number => {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 0) return fail();
  return value;
};
const safe = (value: string | number | bigint): number => {
  const number = Number(value);
  if (!Number.isSafeInteger(number)) throw new MonthlyBudgetError('billing_display_overflow', 503);
  return number;
};
const cents = (value: string) => safe((decimalToPicos(value) + 5_000_000_000n) / 10_000_000_000n);
const amount = (
  body: Record<string, unknown>,
  yuan: string,
  cent: string,
  fallback: string
): string => {
  try {
    const exact = body[yuan] === undefined ? undefined : decimalToPicos(String(body[yuan]));
    const legacy =
      body[cent] === undefined ? undefined : BigInt(integer(body[cent])) * 10_000_000_000n;
    if (
      (exact !== undefined && exact < 0n) ||
      (exact !== undefined &&
        legacy !== undefined &&
        cents(formatPicos(exact)) !== Number(body[cent]))
    )
      return fail();
    return formatPicos(exact ?? legacy ?? decimalToPicos(fallback));
  } catch {
    return fail();
  }
};
const policyView = (r: QueryResultRow) => ({
  id: r.id,
  tenantId: r.tenant_id,
  subjectType: r.subject_type,
  subjectId: r.subject_id,
  tokenLimit: safe(r.token_limit),
  costLimitYuan: Number(r.cost_limit),
  costLimitCents: cents(r.cost_limit),
  costLimit: r.cost_limit,
  warningThresholds: r.warning_thresholds,
  overagePolicy: r.overage_policy,
  temporaryAllowanceTokens: safe(r.temporary_allowance_tokens),
  temporaryAllowanceCostYuan: Number(r.temporary_allowance_cost),
  temporaryAllowanceCostCents: cents(r.temporary_allowance_cost),
  status: r.status,
  updatedBy: r.updated_by,
  createdAt: r.created_at,
  updatedAt: r.updated_at
});
async function audit<Tx>(
  store: MonthlyQuotaAdminStore<Tx>,
  client: Tx,
  actor: Actor,
  action: string,
  resource: string,
  payload: unknown
) {
  await store.execute(client, 'audit', [
    newEntityId(),
    actor.tenantId,
    actor.userId,
    action,
    resource,
    JSON.stringify(payload)
  ]);
}
async function subject<Tx>(
  store: MonthlyQuotaAdminStore<Tx>,
  client: Tx,
  actor: Actor,
  body: Record<string, unknown>
) {
  const type = body.subjectType;
  const id = type === 'tenant' && !body.subjectId ? actor.tenantId : String(body.subjectId ?? '');
  if (type === 'user' || type === 'account') {
    const member = (await store.execute(client, 'memberSubject', [actor.tenantId, type, id]))
      .rows[0];
    if (!member) throw new MonthlyBudgetError('quota_subject_unavailable', 404);
    const binding = await store.budget.attribution(client, actor.tenantId, member.user_id);
    return { type: 'account', id: binding.accountId };
  }
  if (
    (type !== 'tenant' && type !== 'team') ||
    !(await store.subjectExists(client, actor.tenantId, type, id))
  )
    throw new MonthlyBudgetError('quota_subject_unavailable', 404);
  return { type, id };
}

const quota = async <Tx>(
  store: MonthlyQuotaAdminStore<Tx>,
  client: Tx | null,
  tenantId: string
) => {
  const row = (await store.execute(client, 'tenantQuota', [tenantId])).rows[0];
  if (!row) throw new MonthlyBudgetError('billing_policy_unavailable', 503);
  return row;
};

/** Monthly administration shares the dispatch lock and ledger. Request-rate
 * policies are a separate concern and are never written by these endpoints. */
export function registerMonthlyQuotaAdmin<Tx>(
  app: FastifyInstance,
  options: ManagementAuthorization & { monthly: MonthlyQuotaAdminStore<Tx> }
): void {
  const store = options.monthly;
  const route =
    (permission: string, work: (actor: Actor, request: FastifyRequest) => Promise<unknown>) =>
    async (request: FastifyRequest, reply: FastifyReply) => {
      const actor = options.resolveActor(request);
      if (!actor) return reply.code(401).send({ error: { code: 'authentication_required' } });
      if (!(await options.authorize(actor, permission)))
        return reply.code(403).send({ error: { code: 'forbidden' } });
      try {
        return reply.send(await work(actor, request));
      } catch (error) {
        if (error instanceof MonthlyBudgetError)
          return reply.code(error.httpStatus).send({ error: { code: error.code } });
        throw error;
      }
    };
  app.get(
    '/api/v1/quota/reconciliation',
    route('quota.manage', async (actor, request) => {
      const after = (request.query as { after?: unknown }).after;
      if (after !== undefined && (typeof after !== 'string' || after.length > 128)) return fail();
      return store.reconciliation.list(actor.tenantId, typeof after === 'string' ? after : null);
    })
  );
  app.post(
    '/api/v1/quota/reconciliation/:id/retry',
    route('quota.manage', async (actor, request) =>
      store.transaction(actor.tenantId, async (client) => {
        const { id } = request.params as { id: string };
        const previous = (await store.execute(client, 'reconciliationError', [actor.tenantId, id]))
          .rows[0];
        if (!previous) throw new MonthlyBudgetError('billing_reservation_missing', 404);
        const result = await store.execute(client, 'retryReconciliation', [actor.tenantId, id]);
        if (!result.rowCount)
          throw new MonthlyBudgetError('billing_reconciliation_not_retryable', 409);
        await audit(store, client, actor, 'monthly_quota.reconciliation.retry', id, {
          previousError: previous.reconciliation_error
        });
        return { id, status: 'pending' };
      })
    )
  );
  app.get(
    '/api/v1/quota',
    route('workspace.access', async (actor) => tenantView(await quota(store, null, actor.tenantId)))
  );
  app.post(
    '/api/v1/quota/update',
    route('quota.manage', async (actor, request) =>
      tenantView(
        await updateTenantQuota(
          store.editor,
          actor,
          (request.body ?? {}) as Record<string, unknown>
        )
      )
    )
  );
  app.post(
    '/api/v1/quota/policies/upsert',
    route('quota.manage', async (actor, request) =>
      store.transaction(actor.tenantId, async (client) => {
        const body = (request.body ?? {}) as Record<string, unknown>;
        const target = await subject(store, client, actor, body);
        let previous;
        if (target.type === 'account') {
          try {
            previous = await store.budget.accountPolicy(client, actor.tenantId, target.id);
          } catch (error) {
            // An explicit complete replacement resolves ambiguous old policies;
            // partial edits must not silently discard their unspecified values.
            if (
              !(error instanceof MonthlyBudgetError) ||
              error.code !== 'billing_legacy_policy_conflict' ||
              body.tokenLimit === undefined ||
              (body.costLimitYuan === undefined && body.costLimitCents === undefined)
            )
              throw error;
          }
        } else
          previous = (
            await store.execute(client, 'policy', [actor.tenantId, target.type, target.id])
          ).rows[0];
        const policy = {
          tokenLimit:
            body.tokenLimit === undefined
              ? (previous?.token_limit ?? '0')
              : String(integer(body.tokenLimit)),
          cost: amount(body, 'costLimitYuan', 'costLimitCents', previous?.cost_limit ?? '0'),
          temporaryTokens:
            body.temporaryAllowanceTokens === undefined
              ? (previous?.temporary_allowance_tokens ?? '0')
              : String(integer(body.temporaryAllowanceTokens)),
          temporaryCost: amount(
            body,
            'temporaryAllowanceCostYuan',
            'temporaryAllowanceCostCents',
            previous?.temporary_allowance_cost ?? '0'
          ),
          thresholds: body.warningThresholds ?? previous?.warning_thresholds ?? [80, 90, 100],
          overage: body.overagePolicy ?? previous?.overage_policy ?? 'block',
          status: body.status ?? previous?.status ?? 'active'
        };
        if (
          !['block', 'notify'].includes(String(policy.overage)) ||
          !['active', 'disabled'].includes(String(policy.status)) ||
          !Array.isArray(policy.thresholds) ||
          !policy.thresholds.length ||
          policy.thresholds.length > 20 ||
          !policy.thresholds.every(
            (n: unknown) => typeof n === 'number' && Number.isInteger(n) && n > 0 && n <= 100
          )
        )
          return fail();
        const row = (
          await store.execute(client, 'upsertPolicy', [
            (previous?.subject_type === target.type ? previous?.id : null) ?? newEntityId(),
            actor.tenantId,
            target.type,
            target.id,
            policy.tokenLimit,
            policy.cost,
            policy.thresholds,
            policy.overage,
            policy.temporaryTokens,
            policy.temporaryCost,
            policy.status,
            actor.userId
          ])
        ).rows[0];
        const month = billingPeriod(
          new Date(),
          (await quota(store, client, actor.tenantId)).billing_cycle_day
        ).key;
        await store.execute(client, 'savePeriodLimits', [
          actor.tenantId,
          target.type,
          target.id,
          month,
          BigInt(policy.tokenLimit) > 0n
            ? (BigInt(policy.tokenLimit) + BigInt(policy.temporaryTokens)).toString()
            : '0',
          decimalToPicos(policy.cost) > 0n
            ? formatPicos(decimalToPicos(policy.cost) + decimalToPicos(policy.temporaryCost))
            : '0',
          newEntityId()
        ]);
        if (!row) throw new MonthlyBudgetError('quota_policy_unavailable', 503);
        await audit(store, client, actor, 'quota.policy.upsert', row.id, policyView(row));
        return policyView(row);
      })
    )
  );
  app.post(
    '/api/v1/quota/actions',
    route('quota.manage', async (actor, request) =>
      store.transaction(actor.tenantId, async (client) => {
        const body = (request.body ?? {}) as Record<string, unknown>;
        const target = await subject(store, client, actor, body);
        if (typeof body.action !== 'string' || !body.action.trim() || body.action.length > 128)
          return fail();
        await audit(store, client, actor, 'quota.action', target.id, {
          subjectType: target.type,
          action: body.action,
          detail: body.detail ?? {}
        });
        return { status: 'recorded' };
      })
    )
  );
  app.post(
    '/api/v1/quota/usage/reset',
    route('quota.manage', async (actor, request) =>
      store.transaction(actor.tenantId, async (client) => {
        const body = (request.body ?? {}) as Record<string, unknown>;
        const target = await subject(store, client, actor, body);
        if (body.acknowledged !== true || typeof body.reason !== 'string' || !body.reason.trim())
          return fail();
        const month =
          body.month ??
          billingPeriod(new Date(), (await quota(store, client, actor.tenantId)).billing_cycle_day)
            .key;
        if (typeof month !== 'string' || !/^\d{4}-(0[1-9]|1[0-2])$/.test(month)) return fail();
        const before = (
          await store.execute(client, 'period', [actor.tenantId, target.type, target.id, month])
        ).rows[0];
        if (
          target.type === 'account' &&
          (await store.budget.accountRows(client, actor.tenantId, target.id, month)).some(
            (row) => row.subject_type === 'user'
          )
        )
          throw new MonthlyBudgetError('quota_historical_usage_requires_adjustment', 409);
        if (!before) throw new MonthlyBudgetError('quota_not_found', 404);
        if (BigInt(before.reserved_tokens) || decimalToPicos(before.reserved_cost))
          throw new MonthlyBudgetError('quota_has_pending_usage', 409);
        await store.execute(client, 'resetPeriod', [before.id]);
        await audit(store, client, actor, 'quota.usage.reset', before.id, {
          before,
          reason: body.reason
        });
        return {
          tenantId: actor.tenantId,
          subjectType: target.type,
          subjectId: target.id,
          month,
          tokenLimit: safe(before.token_limit),
          costLimitCents: cents(before.cost_limit),
          usedTokens: 0,
          usedCostCents: 0
        };
      })
    )
  );
  app.get(
    '/api/v1/quota/risks',
    route('usage.view_all', async (actor, request) => {
      const month =
        (request.query as { month?: string }).month ??
        billingPeriod(new Date(), (await quota(store, null, actor.tenantId)).billing_cycle_day).key;
      if (!/^\d{4}-(0[1-9]|1[0-2])$/.test(month)) return fail();
      const rows = (await store.execute(null, 'riskRows', [actor.tenantId, month])).rows;
      const percent = (used: bigint, limit: bigint) =>
        limit > 0n ? Number((used * 100n) / limit) : 0;
      return {
        data: rows
          .map((r) => {
            const tokenPercent = percent(BigInt(r.used_tokens), BigInt(r.token_limit));
            const costPercent = percent(decimalToPicos(r.used_cost), decimalToPicos(r.cost_limit));
            const triggeredLevel = Math.max(
              0,
              ...r.warning_thresholds.filter(
                (n: number) => n <= Math.max(tokenPercent, costPercent)
              )
            );
            return {
              tenantId: r.tenant_id,
              subjectType: r.subject_type,
              subjectId: r.subject_id,
              subjectLabel: r.subject_label,
              month,
              tokenLimit: safe(r.token_limit),
              costLimitCents: cents(r.cost_limit),
              usedTokens: safe(r.used_tokens),
              usedCostCents: cents(r.used_cost),
              tokenPercent,
              costPercent,
              triggeredLevel,
              overagePolicy: r.overage_policy,
              primarySource: costPercent > tokenPercent ? 'cost' : 'tokens',
              recommendedAction: triggeredLevel >= 100 ? 'review_quota' : 'monitor'
            };
          })
          .filter((r) => r.triggeredLevel > 0)
      };
    })
  );
  app.get(
    '/api/v1/billing/cost-governance',
    route('usage.view_all', (actor, request) =>
      store.costGovernance(actor.tenantId, request.query as Record<string, unknown>)
    )
  );
  app.get(
    '/api/v1/billing/exchange-rates',
    route('usage.view_all', async (_actor, request) => {
      const query = request.query as { limit?: string; page?: string };
      const limit = Number(query.limit ?? 100);
      const page = Number(query.page ?? 1);
      if (
        !Number.isInteger(limit) ||
        limit < 1 ||
        limit > 1000 ||
        !Number.isSafeInteger(page) ||
        page < 1 ||
        page > 2147483647
      )
        return fail();
      // Read count and rows in one snapshot. A saved page beyond the last
      // record resolves to the last available page, even after deletions.
      const { rows } = await store.execute(null, 'ratesPage', [limit, page]);
      return {
        data: rows
          .filter((r) => r.base_currency !== null)
          .map((r) => ({
            baseCurrency: r.base_currency,
            quoteCurrency: r.quote_currency,
            rateDate: r.rate_date,
            rate: Number(r.rate),
            source: r.source,
            ...(query.page !== undefined ? { rateDecimal: r.rate } : {})
          })),
        ...(query.page !== undefined
          ? {
              pagination: {
                current: Number(rows[0]!.current),
                pageSize: limit,
                total: Number(rows[0]!.total)
              }
            }
          : {})
      };
    })
  );
}
