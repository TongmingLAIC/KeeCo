import type { FastifyInstance, FastifyRequest } from 'fastify';
import { delegationBudgetQuerySchema, delegationsQuerySchema } from '@keeco/contracts';
import {
  listDelegationReadViews,
  type DelegationReadViewDeps,
  type DelegationUsageStore
} from '@keeco/session';

/**
 * Delegation read-view routes (edge-cloud, A05 request, interfaces.md §9.2).
 *
 * Two READ-ONLY faces for the desktop client, mounted only where the
 * delegation composition exists: `GET /api/v1/delegations` renders the
 * joined rows from A04's `listDelegationReadViews` (sessions-domain record
 * + initiator-side outbox facts), and `GET /api/v1/delegation-budget`
 * surfaces the usage store's own `adjustmentFor` summary for ONE budget
 * reference. Thin by construction — this file derives nothing, truncates
 * nothing, computes no balances and releases no reservations; every number
 * on the wire is a store's own read, verbatim:
 *
 *  - The tenant scope comes from the authenticated local actor, exactly like
 *    every other host-local route (no self/center prefix, no body scope).
 *  - `limit` is schema-bounded 1..200 and rejected with 400 outside it —
 *    never silently clamped: a caller asking past the contract's bound must
 *    learn that, not receive a shorter list it cannot tell from a complete
 *    one. The store seam's own cap stays as the defensive layer behind it.
 *  - The budget face has no not-found branch by design: an adjustment for a
 *    reference with no usage facts IS all-zero counts (history is never
 *    fabricated to distinguish "settled nothing" from "never referenced");
 *    the client renders the summary numbers it asked for.
 */

export interface DelegationViewOptions {
  /** The joined-row read seam over the sessions + outbox stores. */
  readonly readDeps: DelegationReadViewDeps;
  /** The usage ledger backing the budget summary face. */
  readonly usage: DelegationUsageStore;
  /** Throws (or 401s via its caller) when no authenticated principal. */
  readonly resolvePrincipal: (request: FastifyRequest) => { readonly tenantId: string };
}

const invalid = (
  request: FastifyRequest,
  message: string
): {
  readonly error: { readonly code: string; readonly message: string; readonly requestId: string };
} => ({
  error: { code: 'INVALID_REQUEST', message, requestId: request.id }
});

function parseQuery<T>(
  request: FastifyRequest,
  reply: { code: (status: number) => { send: (body: unknown) => void } },
  schema: { safeParse: (input: unknown) => { success: boolean; data?: T } },
  query: unknown
): T | undefined {
  const parsed = schema.safeParse(query);
  if (!parsed.success) {
    reply.code(400).send(invalid(request, '委派视图查询无效。'));
    return undefined;
  }
  return parsed.data;
}

export function registerDelegationViewRoutes(
  app: FastifyInstance,
  options: DelegationViewOptions
): void {
  app.get('/api/v1/delegations', async (request, reply) => {
    const principal = options.resolvePrincipal(request);
    const query = parseQuery(request, reply, delegationsQuerySchema, request.query);
    if (!query) return;
    const views = await listDelegationReadViews(
      options.readDeps,
      { tenantId: principal.tenantId },
      { limit: query.limit, list: query.list }
    );
    return { delegations: views };
  });

  app.get('/api/v1/delegation-budget', async (request, reply) => {
    const principal = options.resolvePrincipal(request);
    const query = parseQuery(request, reply, delegationBudgetQuerySchema, request.query);
    if (!query) return;
    // Summary only, verbatim — the optional records detail is not served
    // until a consumer names a need for it (no speculative payload).
    return await options.usage.adjustmentFor(principal.tenantId, query.reference);
  });
}
