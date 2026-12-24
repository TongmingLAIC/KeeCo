/**
 * Enterprise attach endpoints — the
 * DB-backed enterprise profile overlay for browser attach:
 *
 *   GET    /api/v1/interactions/enterprise-attach-endpoints       member discovery
 *   POST   /api/v1/interactions/enterprise-attach-endpoints       tenant admin registers
 *   DELETE /api/v1/interactions/enterprise-attach-endpoints/:id   tenant admin revokes
 *
 * Membership is the sole entitlement and it is LIVE: the resolver joins the
 * caller's current account memberships at every browser.open, so leaving a
 * tenant or revoking a row drops the endpoint from the next resolution — no
 * cache, no epoch to bump, and the account itself plus its personal
 * resources and host-config refs are untouched (A23: 个人资源保留，企业资源
 * 即时按策略失效). Registration is a collective-tenant act: only an
 * organization/team tenant admin may register or revoke, mirroring the
 * tenant_admin gate the participation service uses.
 */

import {
  accountRequired,
  collectiveTenantOf,
  isEnterpriseRegistryAdmin
} from './interaction-enterprise-access.js';
import type { FastifyInstance, FastifyReply } from 'fastify';
import type { Pool } from 'pg';
import { z } from 'zod';
import type { EnterpriseAttachEndpointStore } from '@keeco/interaction-runtime';
import type { EnterpriseAttachResolver } from '@keeco/browser-use';
import type { AccountEnterpriseContext } from '@keeco/identity';

/** Same ref/URL grammar as the config attachEndpoints. */
const endpointBodySchema = z.strictObject({
  expectedTenantId: z.string().min(1).optional(),
  ref: z.string().regex(/^[a-z][a-z0-9-]{0,63}$/),
  url: z
    .string()
    .url()
    .max(2_048)
    .refine(
      (value) => /^https?:|^wss?:/.test(value),
      'attach endpoint must be an http(s)/ws(s) URL'
    )
});

const endpointParamsSchema = z.strictObject({ id: z.string().min(1).max(128) });

/** Live enterprise contexts of an account; identity owns this query. */
export type EnterpriseContextSource = (accountId: string) => Promise<AccountEnterpriseContext[]>;

/**
 * The resolver the browser-use service consumes at every browser.open and at
 * every use-boundary recheck of an already-open resource. The same ref
 * active in MORE THAN ONE of the caller's enterprises is an honest ambiguity
 * — the model quotes a bare ref, so an admin must rename one rather than the
 * runtime silently picking a browser.
 */
export function createEnterpriseAttachResolver(input: {
  contextsOfAccount: EnterpriseContextSource;
  store: EnterpriseAttachEndpointStore;
}): EnterpriseAttachResolver {
  return {
    async resolve({ subjectId: accountId, ref }) {
      const contexts = await input.contextsOfAccount(accountId);
      const active = await input.store.listActive(contexts.map((context) => context.tenantId));
      const matches = active.filter((endpoint) => endpoint.ref === ref);
      if (matches.length > 1) return { endpoint: null, ambiguous: true };
      const match = matches[0];
      return {
        endpoint: match
          ? {
              ref: match.ref,
              url: match.url,
              endpointId: match.id,
              tenantId: match.tenantId
            }
          : null,
        ambiguous: false
      };
    },
    /**
     * Exact-entity liveness: the sealed row must still be ACTIVE in its
     * tenant AND the account must still hold live membership. `listActive`
     * answers both in one read — a revoked row drops out of it, and a
     * same-ref re-registered row is a NEW id that never matches the seal.
     */
    async recheck({ subjectId: accountId, endpointId, tenantId }) {
      const contexts = await input.contextsOfAccount(accountId);
      if (!contexts.some((context) => context.tenantId === tenantId)) return false;
      const active = await input.store.listActive([tenantId]);
      return active.some((endpoint) => endpoint.id === endpointId);
    }
  };
}

export interface InteractionEnterpriseAttachOptions {
  readonly pool: Pool;
  readonly store: EnterpriseAttachEndpointStore;
  readonly contextsOfAccount: EnterpriseContextSource;
  /**
   * Fired after a successful revoke (AGENTS.md 企业策略): the composition
   * sweeps live resources sealed to THIS endpoint row — tombstone each
   * (raising the fence kills leases, controller tokens, watch tickets and
   * WS lanes at or below it) so in-flight use fails fast instead of riding
   * until each lease's TTL. Best-effort from the route's view: a sweep
   * failure never un-revokes the row (the use-boundary recheck fails closed
   * on the revoked row regardless); the response reports it honestly.
   */
  readonly onEndpointRevoked?: (endpoint: {
    id: string;
    tenantId: string;
    ref: string;
  }) => void | Promise<void>;
}

export function registerInteractionEnterpriseAttachRoutes(
  app: FastifyInstance,
  options: InteractionEnterpriseAttachOptions
) {
  const forbidden = (reply: FastifyReply, code: string, message: string) =>
    reply.code(403).send({ error: { code, message } });

  app.get('/api/v1/interactions/enterprise-attach-endpoints', async (request, reply) => {
    const principal = accountRequired(request);
    if (!principal)
      return forbidden(
        reply,
        'account_resolution_required',
        '会话未能解析到权威账号（accountId）。'
      );
    const contexts = await options.contextsOfAccount(principal.accountId);
    const endpoints = await options.store.listActive(contexts.map((context) => context.tenantId));
    const tenantNameOf = new Map(contexts.map((context) => [context.tenantId, context.name]));
    return reply.code(200).send({
      manageableTenantId: (await isEnterpriseRegistryAdmin(options.pool, principal))
        ? principal.tenantId
        : null,
      endpoints: endpoints.map((endpoint) => ({
        id: endpoint.id,
        ref: endpoint.ref,
        tenantId: endpoint.tenantId,
        tenantName: tenantNameOf.get(endpoint.tenantId) ?? '',
        tenantKind: contexts.find((context) => context.tenantId === endpoint.tenantId)?.kind ?? '',
        createdAt: endpoint.createdAt
      }))
    });
  });

  app.post('/api/v1/interactions/enterprise-attach-endpoints', async (request, reply) => {
    const principal = accountRequired(request);
    if (!principal || principal.userId === null || principal.tenantId === null)
      return forbidden(
        reply,
        'account_resolution_required',
        '会话未能解析到权威账号（accountId）。'
      );
    const eligible = await collectiveTenantOf(options.pool, principal.tenantId);
    if (!eligible.ok)
      return eligible.code === 'tenant_not_eligible'
        ? forbidden(reply, 'tenant_not_eligible', '个人或平台空间不能注册企业 attach 端点。')
        : forbidden(reply, 'permission_denied', '该空间不支持企业 attach 端点注册。');
    if (!(await isEnterpriseRegistryAdmin(options.pool, principal)))
      return reply
        .code(403)
        .send({ error: { code: 'permission_denied', message: '只有企业管理员可注册企业端点。' } });
    const body = endpointBodySchema.parse(request.body ?? {});
    if (body.expectedTenantId !== undefined && body.expectedTenantId !== principal.tenantId)
      return forbidden(reply, 'permission_denied', '当前管理企业已改变，请刷新后重试。');
    const registered = await options.store.register({
      tenantId: principal.tenantId,
      ref: body.ref,
      url: body.url,
      createdByAccountId: principal.accountId
    });
    if (!registered.registered)
      return reply
        .code(409)
        .send({ error: { code: 'duplicate_ref', message: '该 ref 已有生效端点。' } });
    return reply.code(201).send({
      endpoint: {
        id: registered.record.id,
        ref: registered.record.ref,
        tenantId: registered.record.tenantId,
        createdAt: registered.record.createdAt
      }
    });
  });

  app.delete('/api/v1/interactions/enterprise-attach-endpoints/:id', async (request, reply) => {
    const principal = accountRequired(request);
    if (!principal || principal.userId === null || principal.tenantId === null)
      return forbidden(
        reply,
        'account_resolution_required',
        '会话未能解析到权威账号（accountId）。'
      );
    const eligible = await collectiveTenantOf(options.pool, principal.tenantId);
    if (!eligible.ok)
      return eligible.code === 'tenant_not_eligible'
        ? forbidden(reply, 'tenant_not_eligible', '个人或平台空间没有企业 attach 端点。')
        : forbidden(reply, 'permission_denied', '该空间不支持企业 attach 端点管理。');
    if (!(await isEnterpriseRegistryAdmin(options.pool, principal)))
      return reply
        .code(403)
        .send({ error: { code: 'permission_denied', message: '只有企业管理员可撤销企业端点。' } });
    const params = endpointParamsSchema.parse(request.params);
    const revoked = await options.store.revoke({
      tenantId: principal.tenantId,
      id: params.id
    });
    if (!revoked)
      return reply.code(404).send({ error: { code: 'not_found', message: '端点不存在。' } });
    // Proactive invalidation sweep — best-effort: the row is revoked (the
    // authoritative fact) either way; a failed sweep is reported, not hidden.
    let sweep: 'done' | 'failed' = 'done';
    if (options.onEndpointRevoked) {
      try {
        await options.onEndpointRevoked({
          id: revoked.id,
          tenantId: revoked.tenantId,
          ref: revoked.ref
        });
      } catch {
        sweep = 'failed';
      }
    }
    return reply.code(200).send({
      endpoint: { id: revoked.id, ref: revoked.ref, revokedAt: revoked.revokedAt },
      sweep
    });
  });
}
