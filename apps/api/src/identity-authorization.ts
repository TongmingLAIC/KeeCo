import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { z } from 'zod';
import {
  AuthorizationUnavailableError,
  RoleAdministrationError,
  type AuthorizationActor,
  type IdentityAuthorizationService,
  type RoleAdministrationKind
} from '@keeco/identity';

/**
 * P01b identity-authorization adapters: the narrow permission port consumed
 * by P21a domains (branding's `tenant.manage`; tags' `workspace.access` /
 * `platform.catalog.manage`) and the two legacy identity governance routes
 * (`GET /api/v1/identity/roles-governance`, `POST /api/v1/users/roles/update`)
 * driven by the real permission service instead of role-name booleans.
 *
 * The adapter never defaults to allow: a decision is only 'allow' when the
 * authority says so, and a dependency failure (AuthorizationUnavailableError)
 * propagates so the calling surface rejects. Production registration happens
 * in the composition root's public-file window; this module only provides the
 * wiring points.
 */

export interface IdentityPermissionPortQuery {
  tenantId: string;
  userId: string;
  permission: string;
}

/**
 * Narrow P21a permission port over the identity authority. Structurally
 * satisfies both `BrandingPermissionPort` and `TagsPermissionPort` (same
 * `{tenantId, userId, permission}` query, same `'allow' | 'deny'` decision,
 * same throw-on-dependency-failure contract) without coupling the identity
 * package to either domain.
 */
export function createIdentityPermissionPort(service: IdentityAuthorizationService): {
  authorize(query: IdentityPermissionPortQuery): Promise<'allow' | 'deny'>;
} {
  return {
    async authorize(query) {
      const decision = await service.authorize({
        subjectId: query.userId,
        scope: { kind: 'tenant', tenantId: query.tenantId },
        permission: query.permission
      });
      return decision.allowed ? 'allow' : 'deny';
    }
  };
}

export interface IdentityAuthorizationRoutesOptions {
  service: IdentityAuthorizationService;
  /** Session→actor mapping from the composition root; a null/absent
   * principal answers 401 exactly like the legacy RequirePermission gate. */
  resolveActor?: (request: FastifyRequest) => AuthorizationActor | null;
}

/** Legacy problem envelope shared with the branding/tags adapters. */
const ROLE_ADMIN_STATUS: Record<RoleAdministrationKind, number> = {
  unauthenticated: 401,
  forbidden: 403,
  invalid: 400,
  unavailable: 503,
  not_found: 404
};

function problem(
  reply: FastifyReply,
  request: FastifyRequest,
  error: RoleAdministrationError
): FastifyReply {
  const status = ROLE_ADMIN_STATUS[error.kind];
  const detail = `${error.message} [${error.code}]`;
  return reply.code(status).send({
    type: 'about:blank',
    title: error.message,
    status,
    code: error.code,
    detail,
    error: detail,
    requestId: request.id
  });
}

/**
 * Port of the legacy `RequirePermission` route gate: 401 without a
 * principal, 403 when the authority denies, 503 when it is unavailable.
 * Returns the admitted actor, or null after sending the problem itself —
 * callers must return the reply when null so the response always sends.
 */
async function requirePermission(
  service: IdentityAuthorizationService,
  actor: AuthorizationActor | null,
  permission: string,
  request: FastifyRequest,
  reply: FastifyReply
): Promise<AuthorizationActor | null> {
  if (!actor) {
    problem(
      reply,
      request,
      new RoleAdministrationError('unauthenticated', 'unauthenticated', 'Authentication required')
    );
    return null;
  }
  let allowed: boolean;
  try {
    const decision = await service.authorize({
      subjectId: actor.userId,
      scope: { kind: 'tenant', tenantId: actor.tenantId },
      permission
    });
    allowed = decision.allowed;
  } catch (error) {
    if (error instanceof AuthorizationUnavailableError) {
      problem(
        reply,
        request,
        new RoleAdministrationError('unavailable', 'identity_unavailable', error.message)
      );
      return null;
    }
    throw error;
  }
  if (!allowed) {
    problem(reply, request, new RoleAdministrationError('forbidden', 'forbidden', 'forbidden'));
    return null;
  }
  return actor;
}

const rolesUpdateSchema = z.strictObject({ roles: z.array(z.string()) });

export function registerIdentityAuthorizationRoutes(
  app: FastifyInstance,
  options: IdentityAuthorizationRoutesOptions
): void {
  const { service } = options;

  // Legacy GET /api/v1/identity/roles-governance: gate workspace.access, then
  // the RoleCatalog reads. The body is the exact legacy RoleGovernance shape
  // (transport/http/governance.go): empty permissions/member views, matrix
  // rows keyed by permission code with the resource domain split.
  app.get('/api/v1/identity/roles-governance', async (request, reply) => {
    const actor = await requirePermission(
      service,
      options.resolveActor?.(request) ?? null,
      'workspace.access',
      request,
      reply
    );
    if (!actor) return reply;
    try {
      const roles = await service.listRoleCatalog(actor);
      const permissions = await service.listPermissionCatalog(actor);
      return reply.send({
        overview: [],
        roles: roles.map((role) => ({
          id: role.id,
          code: role.code,
          name: role.name,
          createdAt: role.createdAt,
          permissions: [],
          dataScopes: [],
          highRiskPermissions: [],
          memberCount: 0,
          system: true,
          editable: false
        })),
        permissionMatrix: permissions.map((permission) => ({
          permissionCode: permission.code,
          resourceDomain: permission.code.split('.')[0],
          action: permission.code,
          dataScope: 'tenant',
          highRisk: false,
          roles: []
        })),
        members: [],
        risks: [],
        generatedAt: new Date().toISOString()
      });
    } catch (error) {
      if (error instanceof RoleAdministrationError) return problem(reply, request, error);
      if (error instanceof AuthorizationUnavailableError) {
        return problem(
          reply,
          request,
          new RoleAdministrationError('unavailable', 'identity_unavailable', error.message)
        );
      }
      throw error;
    }
  });

  // Legacy POST /api/v1/users/roles/update: gate user.create, body {roles},
  // target from ?id=, response echoes the request verbatim — including the
  // legacy quirk that an unmapped code (e.g. the removed 'employee' alias)
  // passes schema validation but fails the catalog lookup as invalid_roles.
  app.post('/api/v1/users/roles/update', async (request, reply) => {
    const actor = await requirePermission(
      service,
      options.resolveActor?.(request) ?? null,
      'user.create',
      request,
      reply
    );
    if (!actor) return reply;
    const query = request.query as Record<string, string | undefined>;
    const id = query['id'] ?? '';
    const parsed = rolesUpdateSchema.safeParse(request.body);
    if (!parsed.success) {
      return problem(
        reply,
        request,
        new RoleAdministrationError('invalid', 'invalid_roles', '角色列表格式无效。')
      );
    }
    const userAgent = request.headers['user-agent'];
    try {
      await service.replaceUserRoles({
        actor,
        tenantId: actor.tenantId,
        userId: id,
        roles: parsed.data.roles,
        ipAddress: request.ip,
        userAgent: typeof userAgent === 'string' ? userAgent : undefined
      });
      return reply.send({ id, roles: parsed.data.roles });
    } catch (error) {
      if (error instanceof RoleAdministrationError) return problem(reply, request, error);
      if (error instanceof AuthorizationUnavailableError) {
        return problem(
          reply,
          request,
          new RoleAdministrationError('unavailable', 'identity_unavailable', error.message)
        );
      }
      throw error;
    }
  });
}
