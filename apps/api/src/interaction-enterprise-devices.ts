/**
 * Enterprise devices (WP12 step 1, design §13/A23 — 设备 overlay) — the
 * DB-backed enterprise device registry face:
 *
 *   GET    /api/v1/interactions/enterprise-devices       member discovery
 *   POST   /api/v1/interactions/enterprise-devices       tenant admin registers
 *   DELETE /api/v1/interactions/enterprise-devices/:nodeId tenant admin revokes
 *
 * Paired nodes pair to ONE account; this registry is how an enterprise
 * makes company-provided nodes usable by every LIVE member without pairing
 * per member. Membership is the sole entitlement and it is LIVE: discovery
 * joins the caller's current account memberships, so leaving a tenant or
 * revoking a row drops the device from the next resolution — no cache, no
 * epoch to bump, and the node credential, its pairing account and personal
 * devices are untouched (A23: 个人资源保留，企业资源即时按策略失效).
 * Registration is a collective-tenant act mirroring the attach overlay's
 * gates: only an organization/team tenant admin may register or revoke, and
 * only a node paired to the calling admin's own account with an active
 * credential may be registered — a node id from another account is
 * indistinguishable from an unknown one. Discovery is live in the same way:
 * a registration whose node credential is later revoked is dead on the wire,
 * so members no longer see it; the managing admin still does, flagged, so
 * the stale registration can be revoked.
 *
 * Union semantics (deliberate contrast with attach refs): the same node
 * registered by two of the caller's enterprises grants twice — discovery
 * lists both rows with their tenant names; there is no ambiguity to refuse
 * because eligibility is a capability grant over a node identity, not a
 * model-quoted alias resolving to a per-enterprise URL.
 *
 * Honest boundary: the remote dispatch consumer of this eligibility composes
 * with WP08/WP11 remote providers — the registry and discovery face land
 * now, dispatch-side consumption rides that seam.
 */

import {
  accountRequired,
  collectiveTenantOf,
  isEnterpriseRegistryAdmin
} from './interaction-enterprise-access.js';
import type { FastifyInstance, FastifyReply } from 'fastify';
import type { Pool } from 'pg';
import { z } from 'zod';
import { entityIdSchema } from '@keeco/interaction-contracts';
import type { EnterpriseDeviceStore } from '@keeco/interaction-node';
import type { AccountEnterpriseContext } from '@keeco/identity';

const deviceBodySchema = z.strictObject({
  expectedTenantId: z.string().min(1).optional(),
  nodeId: entityIdSchema,
  /** Operator-facing label; not a model-resolvable alias. */
  label: z.string().min(1).max(120).optional()
});

const deviceParamsSchema = z.strictObject({ nodeId: entityIdSchema });

/** Live enterprise contexts of an account; identity owns this query. */
export type EnterpriseContextSource = (accountId: string) => Promise<AccountEnterpriseContext[]>;

export interface InteractionEnterpriseDeviceOptions {
  readonly pool: Pool;
  readonly store: EnterpriseDeviceStore;
  readonly contextsOfAccount: EnterpriseContextSource;
}

/** Node ids of the given set whose credential exists and is not revoked. */
async function activeNodeCredentials(pool: Pool, nodeIds: readonly string[]): Promise<Set<string>> {
  if (nodeIds.length === 0) return new Set();
  const result = await pool.query<{ node_id: string }>(
    'SELECT node_id FROM interaction_node_credentials WHERE node_id = ANY($1::text[]) AND revoked_at IS NULL',
    [nodeIds]
  );
  return new Set(result.rows.map((row) => row.node_id));
}

export function registerInteractionEnterpriseDeviceRoutes(
  app: FastifyInstance,
  options: InteractionEnterpriseDeviceOptions
) {
  const forbidden = (reply: FastifyReply, code: string, message: string) =>
    reply.code(403).send({ error: { code, message } });

  app.get('/api/v1/interactions/enterprise-devices', async (request, reply) => {
    const principal = accountRequired(request);
    if (!principal)
      return forbidden(
        reply,
        'account_resolution_required',
        '会话未能解析到权威账号（accountId）。'
      );
    const contexts = await options.contextsOfAccount(principal.accountId);
    const registered = await options.store.listActive(contexts.map((context) => context.tenantId));
    const contextOf = new Map(contexts.map((context) => [context.tenantId, context]));
    const manageableTenantId = (await isEnterpriseRegistryAdmin(options.pool, principal))
      ? principal.tenantId
      : null;
    const activeNodes = await activeNodeCredentials(
      options.pool,
      registered.map((device) => device.nodeId)
    );
    // A registration is usable only while its node credential is active. The
    // managing admin still sees the dead row so it can be revoked.
    const devices = registered.filter(
      (device) =>
        activeNodes.has(device.nodeId) ||
        (manageableTenantId !== null && device.tenantId === manageableTenantId)
    );
    return reply.code(200).send({
      manageableTenantId,
      devices: devices.map((device) => {
        const context = contextOf.get(device.tenantId);
        return {
          id: device.id,
          nodeId: device.nodeId,
          label: device.label,
          tenantId: device.tenantId,
          tenantName: context?.name ?? '',
          tenantKind: context?.kind ?? '',
          createdAt: device.createdAt,
          credentialActive: activeNodes.has(device.nodeId)
        };
      })
    });
  });

  app.post('/api/v1/interactions/enterprise-devices', async (request, reply) => {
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
        ? forbidden(reply, 'tenant_not_eligible', '个人或平台空间不能注册企业设备。')
        : forbidden(reply, 'permission_denied', '该空间不支持企业设备注册。');
    if (!(await isEnterpriseRegistryAdmin(options.pool, principal)))
      return reply
        .code(403)
        .send({ error: { code: 'permission_denied', message: '只有企业管理员可注册企业设备。' } });
    const body = deviceBodySchema.parse(request.body ?? {});
    if (body.expectedTenantId !== undefined && body.expectedTenantId !== principal.tenantId)
      return forbidden(reply, 'permission_denied', '当前管理企业已改变，请刷新后重试。');
    const credential = await options.pool.query<{ revoked_at: string | Date | null }>(
      'SELECT revoked_at FROM interaction_node_credentials WHERE node_id = $1 AND account_id = $2',
      [body.nodeId, principal.accountId]
    );
    const ownedNode = credential.rows[0];
    // Unknown and foreign-owned nodes are indistinguishable (404) — only an
    // active node paired to the calling admin's account may be registered.
    if (!ownedNode)
      return reply.code(404).send({
        error: { code: 'node_not_found', message: '该账号下没有此节点。' }
      });
    if (ownedNode.revoked_at !== null)
      return reply.code(409).send({
        error: { code: 'node_revoked', message: '该节点凭证已撤销，无法注册为企业设备。' }
      });
    const registered = await options.store.register({
      tenantId: principal.tenantId,
      nodeId: body.nodeId,
      ...(body.label === undefined ? {} : { label: body.label }),
      createdByAccountId: principal.accountId
    });
    if (!registered.registered)
      return reply
        .code(409)
        .send({ error: { code: 'duplicate_node', message: '该节点已是生效企业设备。' } });
    return reply.code(201).send({
      device: {
        id: registered.record.id,
        nodeId: registered.record.nodeId,
        tenantId: registered.record.tenantId,
        createdAt: registered.record.createdAt
      }
    });
  });

  app.delete('/api/v1/interactions/enterprise-devices/:nodeId', async (request, reply) => {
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
        ? forbidden(reply, 'tenant_not_eligible', '个人或平台空间没有企业设备。')
        : forbidden(reply, 'permission_denied', '该空间不支持企业设备管理。');
    if (!(await isEnterpriseRegistryAdmin(options.pool, principal)))
      return reply
        .code(403)
        .send({ error: { code: 'permission_denied', message: '只有企业管理员可撤销企业设备。' } });
    const params = deviceParamsSchema.parse(request.params);
    const { registrationId } = z
      .object({ registrationId: entityIdSchema.optional() })
      .parse(request.query);
    const revoked = await options.store.revoke({
      ...(registrationId ? { registrationId } : {}),
      tenantId: principal.tenantId,
      nodeId: params.nodeId
    });
    if (!revoked)
      return reply.code(404).send({ error: { code: 'not_found', message: '该设备不存在。' } });
    return reply.code(200).send({
      device: { id: revoked.id, nodeId: revoked.nodeId, revokedAt: revoked.revokedAt }
    });
  });
}
