import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import {
  EnterpriseCodeError,
  normalizeEnterpriseCode,
  type EnterpriseCodeFailure,
  type EnterpriseCodeService
} from '@keeco/identity';

/**
 * Enterprise-code surface for an account joining an organization:
 *
 * - GET  /api/public/v1/enterprise-codes/resolve — public pre-confirmation
 *   (journey two's "confirm the organization name" step; the code itself is
 *   the credential, so possession implies the right to see the name).
 * - POST /api/v1/enterprise-codes/redeem — any authenticated user joins the
 *   organization as an invited member; the personal space is kept.
 * - GET/POST /api/v1/enterprise-codes + /revoke — organization-side code
 *   management, gated by user.create; every mutation is audited.
 */

export interface EnterpriseCodeRouteOptions {
  codes: EnterpriseCodeService | null;
  authorize: (actor: { tenantId: string; userId: string }, permission: string) => Promise<boolean>;
  resolveActor: (request: FastifyRequest) => { tenantId: string; userId: string } | null;
}

const FAILURE_STATUS: Record<EnterpriseCodeFailure, number> = {
  code_not_found: 404,
  code_revoked: 410,
  code_expired: 410,
  not_organization: 404,
  already_member: 409,
  account_authentication_required: 403
};

function codeError(reply: FastifyReply, error: EnterpriseCodeError): FastifyReply {
  return reply.code(FAILURE_STATUS[error.code]).send({
    error: { code: error.code, message: error.message }
  });
}

export function registerEnterpriseCodeRoutes(
  app: FastifyInstance,
  options: EnterpriseCodeRouteOptions
): void {
  const { codes, authorize, resolveActor } = options;

  const requireActor = async (
    request: FastifyRequest,
    reply: FastifyReply
  ): Promise<{ tenantId: string; userId: string } | null> => {
    const actor = resolveActor(request);
    if (!actor) {
      reply.code(401).send({
        error: { code: 'authentication_required', message: 'Authentication is required.' }
      });
      return null;
    }
    return actor;
  };

  const requireCodeAdmin = async (
    request: FastifyRequest,
    reply: FastifyReply
  ): Promise<{ tenantId: string; userId: string } | null> => {
    const actor = await requireActor(request, reply);
    if (!actor) return null;
    if (!(await authorize(actor, 'user.create'))) {
      reply.code(403).send({ error: { code: 'forbidden', message: 'Permission is required.' } });
      return null;
    }
    return actor;
  };

  const unavailable = (reply: FastifyReply) =>
    reply.code(503).send({
      error: {
        code: 'identity_unavailable',
        message: 'Enterprise codes are unavailable without a configured database'
      }
    });

  app.get('/api/public/v1/enterprise-codes/resolve', async (request, reply) => {
    reply.header('Cache-Control', 'no-store');
    if (!codes) return unavailable(reply);
    const code = String((request.query as { code?: string }).code ?? '');
    if (!code.trim()) {
      return reply
        .code(400)
        .send({ error: { code: 'invalid_request', message: '请输入企业邀请码。' } });
    }
    const resolved = await codes.resolve(code);
    if (!resolved) {
      return reply
        .code(404)
        .send({ error: { code: 'code_not_found', message: 'Enterprise code not found' } });
    }
    return { tenantId: resolved.tenantId, organizationName: resolved.organizationName };
  });

  app.post('/api/v1/enterprise-codes/redeem', async (request, reply) => {
    if (!codes) return unavailable(reply);
    const actor = request.accountPrincipal ? null : await requireActor(request, reply);
    const source =
      request.accountPrincipal?.authentication ??
      request.sessionPrincipal?.accountAuthentication ??
      request.sessionPrincipal?.authenticatedUserId ??
      actor?.userId;
    if (!source) return reply;
    const body = (request.body ?? {}) as { code?: unknown; displayName?: unknown };
    if (typeof body.code !== 'string' || !body.code.trim()) {
      return reply
        .code(400)
        .send({ error: { code: 'invalid_request', message: '请输入企业邀请码。' } });
    }
    try {
      const result = await codes.redeem({
        code: body.code,
        actorUserId: source,
        ...(typeof body.displayName === 'string' ? { displayName: body.displayName } : {}),
        ipAddress: request.ip ?? undefined,
        userAgent: request.headers['user-agent'] ?? undefined
      });
      return reply.code(201).send({
        tenantId: result.tenantId,
        organizationName: result.organizationName,
        status: 'invited'
      });
    } catch (error) {
      if (error instanceof EnterpriseCodeError) return codeError(reply, error);
      throw error;
    }
  });

  app.get('/api/v1/enterprise-codes', async (request, reply) => {
    if (!codes) return unavailable(reply);
    const actor = await requireCodeAdmin(request, reply);
    if (!actor) return reply;
    const records = await codes.list(actor.tenantId);
    return {
      data: records.map((record) => ({
        id: record.id,
        tenantId: record.tenantId,
        label: record.label,
        status: record.status,
        expiresAt: record.expiresAt,
        createdBy: record.createdBy,
        createdAt: record.createdAt,
        revokedAt: record.revokedAt,
        codeMask: mask(record.code)
      }))
    };
  });

  app.post('/api/v1/enterprise-codes', async (request, reply) => {
    reply.header('Cache-Control', 'no-store');
    if (!codes) return unavailable(reply);
    const actor = await requireCodeAdmin(request, reply);
    if (!actor) return reply;
    const body = (request.body ?? {}) as { label?: unknown; expiresAt?: unknown };
    try {
      const record = await codes.issue({
        tenantId: actor.tenantId,
        actorUserId: actor.userId,
        ...(typeof body.label === 'string' ? { label: body.label } : {}),
        ...(typeof body.expiresAt === 'string' ? { expiresAt: body.expiresAt } : {}),
        ipAddress: request.ip ?? undefined,
        userAgent: request.headers['user-agent'] ?? undefined
      });
      // The full code is shown exactly once, at issuance.
      return reply.code(201).send(record);
    } catch (error) {
      if (error instanceof EnterpriseCodeError) return codeError(reply, error);
      throw error;
    }
  });

  app.post('/api/v1/enterprise-codes/revoke', async (request, reply) => {
    if (!codes) return unavailable(reply);
    const actor = await requireCodeAdmin(request, reply);
    if (!actor) return reply;
    const id = String((request.query as { id?: string }).id ?? '').trim();
    if (!id) {
      return reply
        .code(400)
        .send({ error: { code: 'invalid_request', message: '缺少企业邀请码标识。' } });
    }
    try {
      await codes.revoke({
        tenantId: actor.tenantId,
        codeId: id,
        actorUserId: actor.userId,
        ipAddress: request.ip ?? undefined,
        userAgent: request.headers['user-agent'] ?? undefined
      });
      return { ok: true };
    } catch (error) {
      if (error instanceof EnterpriseCodeError) return codeError(reply, error);
      throw error;
    }
  });
}

/** List views never expose the full code — a masked hint is enough to manage. */
function mask(code: string): string {
  const normalized = normalizeEnterpriseCode(code);
  return normalized.length >= 4 ? `…${normalized.slice(-4)}` : '…';
}
