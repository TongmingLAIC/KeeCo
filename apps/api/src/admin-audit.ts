import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import type { AdminAuditStore } from './storage/admin-audit-store.js';
import { z } from 'zod';

const querySchema = z.object({
  tenantId: z.string().trim().max(128).optional(),
  id: z.string().trim().max(128).optional(),
  action: z.string().trim().max(160).optional(),
  resourceType: z.string().trim().max(160).optional(),
  resourceId: z.string().trim().max(256).optional(),
  limit: z.coerce.number().int().min(1).max(200).default(50),
  offset: z.coerce.number().int().min(0).max(100000).default(0)
});
type Actor = { tenantId: string; userId: string };

function displayTenantName(value: string | null): string | undefined {
  const name = value?.trim();
  if (!name || Array.from(name).some((char) => char.charCodeAt(0) < 32)) return;
  return name;
}

function displayActorEmail(value: string | null): string | undefined {
  const email = value?.trim();
  if (!email || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) return;
  return email;
}

/** Only a real timestamp is returned. Arbitrary payload text is dropped. */
function inviteExpiry(value: string | null): string | undefined {
  if (
    !value ||
    !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?(?:Z|[+-]\d{2}:\d{2})$/.test(value)
  )
    return;
  const time = Date.parse(value);
  if (Number.isNaN(time)) return;
  return new Date(time).toISOString();
}

/** Identity/authorization events only. Raw payloads and request metadata may
 * contain credentials or personal data and are deliberately not projected. */
export function registerAdminAuditRoutes(
  app: FastifyInstance,
  options: {
    store: AdminAuditStore;
    resolveActor: (request: FastifyRequest) => Actor | null;
    authorize: (actor: Actor, permission: string) => Promise<boolean>;
    authorizePlatform?: (actor: Actor, permission: string) => Promise<boolean>;
  }
) {
  const handler =
    (scope: 'tenant' | 'platform') => async (request: FastifyRequest, reply: FastifyReply) => {
      const actor = options.resolveActor(request);
      if (!actor)
        return reply
          .code(401)
          .send({ error: { code: 'authentication_required', message: '请先登录' } });
      const allowed =
        scope === 'tenant'
          ? await options.authorize(actor, 'audit.view')
          : await options.authorizePlatform?.(actor, 'platform.audit.view');
      if (!allowed)
        return reply.code(403).send({ error: { code: 'forbidden', message: '无权查看审计记录' } });
      const parsed = querySchema.safeParse(request.query);
      if (!parsed.success)
        return reply
          .code(400)
          .send({ error: { code: 'audit_query_invalid', message: '审计查询条件无效' } });
      const query = parsed.data;
      try {
        const rows = await options.store.list({
          ...query,
          tenantId: scope === 'tenant' ? actor.tenantId : (query.tenantId ?? null),
          limit: query.limit + 1
        });
        return {
          data: rows.slice(0, query.limit).map((row) => ({
            id: row.id,
            tenantId: row.tenant_id,
            tenantName: displayTenantName(row.tenant_name),
            actorId: row.actor_id ?? undefined,
            actorEmail: displayActorEmail(row.actor_email),
            action: row.action,
            resourceType: row.resource_type,
            resourceId: row.resource_id,
            expiresAt:
              row.action === 'enterprise_code.issue'
                ? inviteExpiry(row.invite_expires_at)
                : undefined,
            createdAt: row.created_at.toISOString()
          })),
          hasMore: rows.length > query.limit,
          source: 'identity-authorization'
        };
      } catch (error) {
        request.log.error({ err: error }, '身份审计查询失败');
        return reply
          .code(503)
          .send({ error: { code: 'audit_unavailable', message: '审计记录暂不可用' } });
      }
    };
  app.get('/api/v1/audit', handler('tenant'));
  app.get('/api/center/v1/audit', handler('platform'));
}
