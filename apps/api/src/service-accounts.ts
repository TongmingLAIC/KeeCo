import {
  keyModelIds,
  keyExpiration,
  validKeyModelScope,
  type KeyCatalog
} from './gateway-key-models.js';
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { z } from 'zod';
import {
  AuthorizationUnavailableError,
  ServiceAccountError,
  type AuthorizationActor,
  type IdentityAuthorizationService,
  type ServiceAccountRecord,
  type ServiceAccountService
} from '@keeco/identity';
import {
  GatewayKeyError,
  type GatewayApiKeyView,
  type GatewayKeyService,
  type GovernedGatewayKeyService
} from '@keeco/model-gateway';

const SERVICE_ACCOUNT_STATUS: Record<ServiceAccountError['kind'], number> = {
  unauthenticated: 401,
  forbidden: 403,
  invalid: 400,
  unavailable: 503,
  not_found: 404
};

/** Legacy mapAPIKeyError: service-account failures share the key error codes. */
function serviceAccountProblemCode(error: ServiceAccountError): string {
  switch (error.kind) {
    case 'unauthenticated':
      return 'authentication_required';
    case 'forbidden':
      return 'api_manage_required';
    case 'invalid':
      return 'invalid_gateway_api_key_request';
    case 'not_found':
      return 'gateway_api_key_not_found';
    default:
      return 'identity_unavailable';
  }
}

const GATEWAY_KEY_STATUS: Record<string, { status: number; code: string }> = {
  gateway_key_expired: { status: 403, code: 'gateway_key_expired' },
  gateway_key_revoked: { status: 403, code: 'gateway_key_revoked' },
  gateway_key_rotation_due: { status: 403, code: 'gateway_key_rotation_due' },
  gateway_key_invalid: { status: 400, code: 'invalid_gateway_api_key_request' },
  gateway_key_forbidden: { status: 403, code: 'gateway_api_key_forbidden' },
  gateway_key_not_found: { status: 404, code: 'gateway_api_key_not_found' },
  // Admission gate: the service stopped admitting during
  // shutdown — the routes are draining, so this is availability, not a
  // client error.
  gateway_key_unavailable: { status: 503, code: 'gateway_unavailable' }
};

function problem(
  reply: FastifyReply,
  request: FastifyRequest,
  status: number,
  code: string,
  message: string
): FastifyReply {
  const detail = `${message} [${code}]`;
  return reply.code(status).send({
    type: 'about:blank',
    title: message,
    status,
    code,
    detail,
    error: detail,
    requestId: request.id
  });
}

/** Port of the legacy `actor(w, r, manage=true)` gate. */
async function requireManage(
  authorization: IdentityAuthorizationService,
  actor: AuthorizationActor | null,
  request: FastifyRequest,
  reply: FastifyReply
): Promise<AuthorizationActor | null> {
  if (!actor) {
    problem(reply, request, 401, 'authentication_required', 'Authentication required.');
    return null;
  }
  let allowed: boolean;
  try {
    const decision = await authorization.authorize({
      subjectId: actor.userId,
      scope: { kind: 'tenant', tenantId: actor.tenantId },
      permission: 'api.manage'
    });
    allowed = decision.allowed;
  } catch (error) {
    if (error instanceof AuthorizationUnavailableError) {
      problem(reply, request, 503, 'identity_unavailable', error.message);
      return null;
    }
    throw error;
  }
  if (!allowed) {
    problem(reply, request, 403, 'api_manage_required', 'API management permission is required.');
    return null;
  }
  return actor;
}

/** Map a route error to the legacy problem envelope; unknown errors rethrow. */
function replyProblem(reply: FastifyReply, request: FastifyRequest, error: unknown): FastifyReply {
  if (error instanceof ServiceAccountError) {
    return problem(
      reply,
      request,
      SERVICE_ACCOUNT_STATUS[error.kind],
      serviceAccountProblemCode(error),
      error.message
    );
  }
  if (error instanceof GatewayKeyError) {
    const mapped = GATEWAY_KEY_STATUS[error.code];
    if (mapped) return problem(reply, request, mapped.status, mapped.code, error.message);
  }
  if (error instanceof AuthorizationUnavailableError) {
    return problem(reply, request, 503, 'identity_unavailable', error.message);
  }
  throw error;
}

// Go's DecodeJSON leaves absent fields at their zero value; these schemas do
// the same (no strictness, every field optional with a default).
const scopeArrays = {
  scopes: z.array(z.string()).optional().default([]),
  endpointScope: z.array(z.string()).optional().default([]),
  modelScope: z.array(z.string()).optional().default([]),
  workspaceScope: z.array(z.string()).optional().default([]),
  ipAllowlist: z.array(z.string()).optional().default([])
};

const upsertAccountSchema = z.object({
  name: z.string().optional().default(''),
  description: z.string().optional().default(''),
  ownerUserId: z.string().optional().default(''),
  status: z.string().optional().default(''),
  ...scopeArrays
});

const createKeySchema = z.strictObject({
  name: z.string().trim().min(1).max(128),
  expiresAt: keyExpiration,
  modelScope: keyModelIds
});

const rotateKeySchema = z.object({
  overlapHours: z.number().optional().default(0),
  reason: z.string().optional().default('')
});

/** Legacy serviceAccountDTO map, field-for-field. */
function serviceAccountView(record: ServiceAccountRecord): Record<string, unknown> {
  return {
    id: record.id,
    tenantId: record.tenantId,
    ownerUserId: record.ownerUserId,
    name: record.name,
    description: record.description,
    status: record.status,
    scopes: [...record.scopes],
    endpointScope: [...record.endpointScope],
    modelScope: [...record.modelScope],
    workspaceScope: [...record.workspaceScope],
    ipAllowlist: [...record.ipAllowlist],
    createdAt: record.createdAt,
    updatedAt: record.updatedAt
  };
}

function scopeArray(scopes: Record<string, unknown>, key: string): string[] {
  const value = scopes[key];
  return Array.isArray(value) ? value.map((entry) => String(entry)) : [];
}

function apiKeyView(view: GatewayApiKeyView): Record<string, unknown> {
  return {
    id: view.id,
    tenantId: view.tenantId,
    userId: view.userId,
    ...(view.serviceAccountId ? { serviceAccountId: view.serviceAccountId } : {}),
    name: view.name,
    recoverable: view.recoverable,
    rotationDueAt: view.rotationDueAt,
    tokenPreview: view.tokenPreview,
    status: view.status,
    scopes: scopeArray(view.scopes, 'names'),
    endpointScope: scopeArray(view.scopes, 'endpoints'),
    modelScope: scopeArray(view.scopes, 'models'),
    workspaceScope: scopeArray(view.scopes, 'workspaces'),
    ipAllowlist: scopeArray(view.scopes, 'ipAllowlist'),
    ...(view.lastUsedAt ? { lastUsedAt: view.lastUsedAt } : {}),
    ...(view.expiresAt ? { expiresAt: view.expiresAt } : {}),
    ...(view.revokedAt ? { revokedAt: view.revokedAt } : {}),
    createdAt: view.createdAt,
    updatedAt: view.updatedAt
  };
}

export interface ServiceAccountRoutesOptions {
  /** Identity service-account governance. */
  accounts: ServiceAccountService;
  /** Governed account-bound keys. */
  governed: GovernedGatewayKeyService;
  keys: Pick<GatewayKeyService, 'list' | 'copy' | 'canSeal'>;
  catalog: KeyCatalog;
  auditCopy: (actor: AuthorizationActor, id: string, serviceAccountId: string) => Promise<void>;
  /** The route-level api.manage gate. */
  authorization: IdentityAuthorizationService;
  /** Session→actor mapping from the composition root; absent principal = 401. */
  resolveActor?: (request: FastifyRequest) => AuthorizationActor | null;
}

export function registerServiceAccountRoutes(
  app: FastifyInstance,
  options: ServiceAccountRoutesOptions
): void {
  const actorOf = (request: FastifyRequest): AuthorizationActor | null =>
    options.resolveActor?.(request) ?? null;

  app.get('/api/v1/service-accounts/governance', async (request, reply) => {
    const actor = await requireManage(options.authorization, actorOf(request), request, reply);
    if (!actor) return reply;
    try {
      const [accounts, all, models] = await Promise.all([
        options.accounts.list(actor),
        options.keys.list(actor.tenantId),
        options.catalog(actor, true)
      ]);
      const keys = all.filter(
        (k) => !!k.serviceAccountId && k.status === 'active' && k.recoverable
      );
      const now = new Date();
      const expiringHorizon = now.getTime() + 30 * 24 * 3_600_000;
      const live = keys.filter((key) => {
        const account = accounts.find((account) => account.id === key.serviceAccountId);
        return (
          account?.status === 'active' &&
          (!key.expiresAt || Date.parse(key.expiresAt) > now.getTime()) &&
          (!key.rotationDueAt || Date.parse(key.rotationDueAt) > now.getTime()) &&
          scopeArray(key.scopes, 'models').some(
            (id) => account.modelScope.includes(id) && models.some((model) => model.id === id)
          )
        );
      });
      const expiring = live.filter(
        (key) =>
          key.expiresAt !== null &&
          new Date(key.expiresAt).getTime() > now.getTime() &&
          new Date(key.expiresAt).getTime() < expiringHorizon
      ).length;
      return reply.send({
        overview: [
          {
            Key: 'service_accounts',
            Label: '服务账号',
            Value: accounts.length,
            Detail: '租户机器身份',
            Tone: 'blue'
          },
          {
            Key: 'api_keys',
            Label: 'API Key',
            Value: keys.length,
            Detail: '服务账号密钥',
            Tone: 'blue'
          },
          {
            Key: 'active_keys',
            Label: '有效 Key',
            Value: live.length,
            Detail: '当前有效',
            Tone: 'green'
          },
          {
            Key: 'expiring_keys',
            Label: '即将过期',
            Value: expiring,
            Detail: '30 天内到期',
            Tone: 'orange'
          }
        ],
        models,
        serviceAccounts: accounts.map(serviceAccountView),
        keys: keys.map(apiKeyView),
        risks: [],
        generatedAt: now.toISOString()
      });
    } catch (error) {
      return replyProblem(reply, request, error);
    }
  });

  app.post('/api/v1/service-accounts', async (request, reply) => {
    const actor = await requireManage(options.authorization, actorOf(request), request, reply);
    if (!actor) return reply;
    const parsed = upsertAccountSchema.safeParse(request.body ?? {});
    if (!parsed.success) {
      return problem(
        reply,
        request,
        400,
        'invalid_gateway_api_key_request',
        'Gateway API key request is invalid.'
      );
    }
    try {
      const available = await options.catalog(actor, true);
      if (
        !keyModelIds.safeParse(parsed.data.modelScope).success ||
        !parsed.data.modelScope.every((id) => available.some((m) => m.id === id))
      )
        return problem(reply, request, 400, 'invalid_model_scope', '请选择可用的企业模型。');
      const created = await options.accounts.create(actor, {
        tenantId: actor.tenantId,
        ...parsed.data
      });
      return reply.code(201).send(serviceAccountView(created));
    } catch (error) {
      return replyProblem(reply, request, error);
    }
  });

  app.post('/api/v1/service-accounts/update', async (request, reply) => {
    const actor = await requireManage(options.authorization, actorOf(request), request, reply);
    if (!actor) return reply;
    const id = (request.query as Record<string, string | undefined>)['id'] ?? '';
    const parsed = upsertAccountSchema.safeParse(request.body ?? {});
    if (!parsed.success) {
      return problem(
        reply,
        request,
        400,
        'invalid_gateway_api_key_request',
        'Gateway API key request is invalid.'
      );
    }
    try {
      const available = await options.catalog(actor, true);
      if (
        parsed.data.status !== 'disabled' &&
        (!keyModelIds.safeParse(parsed.data.modelScope).success ||
          !parsed.data.modelScope.every((id) => available.some((m) => m.id === id)))
      )
        return problem(reply, request, 400, 'invalid_model_scope', '请选择可用的企业模型。');
      const updated = await options.accounts.update(actor, id, {
        tenantId: actor.tenantId,
        ...parsed.data
      });
      return reply.send(serviceAccountView(updated));
    } catch (error) {
      return replyProblem(reply, request, error);
    }
  });

  app.post('/api/v1/service-accounts/api-keys', async (request, reply) => {
    const actor = await requireManage(options.authorization, actorOf(request), request, reply);
    if (!actor) return reply;
    const serviceAccountId = (request.query as Record<string, string | undefined>)['id'] ?? '';
    const parsed = createKeySchema.safeParse(request.body ?? {});
    if (!parsed.success) {
      return problem(
        reply,
        request,
        400,
        'invalid_gateway_api_key_request',
        'Gateway API key request is invalid.'
      );
    }
    try {
      if (!options.keys.canSeal)
        return problem(reply, request, 503, 'gateway_unavailable', '密钥加密服务不可用。');
      const available = await options.catalog(actor, true);
      if (!validKeyModelScope(parsed.data.modelScope, available))
        return problem(
          reply,
          request,
          403,
          'invalid_model_scope',
          '请选择可用且调用标识不重复的企业模型。'
        );
      const created = await options.governed.create(actor, { serviceAccountId, ...parsed.data });
      return reply.code(201).send({ key: apiKeyView(created.key) });
    } catch (error) {
      return replyProblem(reply, request, error);
    }
  });

  app.post('/api/v1/service-accounts/api-keys/copy', async (request, reply) => {
    reply.header('Cache-Control', 'no-store');
    const actor = await requireManage(options.authorization, actorOf(request), request, reply);
    if (!actor) return reply;
    const parsed = z
      .strictObject({ id: z.uuid(), serviceAccountId: z.uuid() })
      .safeParse(request.body);
    if (!parsed.success)
      return problem(reply, request, 400, 'invalid_gateway_api_key_request', '密钥标识无效。');
    const { id, serviceAccountId } = parsed.data;
    try {
      const account = await options.accounts.authority.read({
        tenantId: actor.tenantId,
        subjectId: serviceAccountId
      });
      if (account?.status !== 'active' || account.owner.status !== 'active')
        return problem(reply, request, 403, 'gateway_key_forbidden', '服务账号已停用。');
      const token = await options.keys.copy(actor.tenantId, id, { serviceAccountId });
      await options.auditCopy(actor, id, serviceAccountId);
      return { token };
    } catch (error) {
      return replyProblem(reply, request, error);
    }
  });

  app.post('/api/v1/service-accounts/api-keys/rotate', async (request, reply) => {
    const actor = await requireManage(options.authorization, actorOf(request), request, reply);
    if (!actor) return reply;
    const keyId = (request.query as Record<string, string | undefined>)['id'] ?? '';
    const parsed = rotateKeySchema.safeParse(request.body ?? {});
    if (!parsed.success) {
      return problem(
        reply,
        request,
        400,
        'invalid_gateway_api_key_request',
        'Gateway API key request is invalid.'
      );
    }
    const hours = parsed.data.overlapHours;
    if (hours > 720) {
      return problem(
        reply,
        request,
        400,
        'invalid_gateway_api_key_request',
        'Gateway API key request is invalid.'
      );
    }
    try {
      if (!options.keys.canSeal)
        return problem(reply, request, 503, 'gateway_unavailable', '密钥加密服务不可用。');
      const rotated = await options.governed.rotate(actor, keyId, {
        overlapHours: hours,
        reason: parsed.data.reason
      });
      return reply.code(201).send({ key: apiKeyView(rotated.key) });
    } catch (error) {
      return replyProblem(reply, request, error);
    }
  });

  app.post('/api/v1/service-accounts/api-keys/delete', async (request, reply) => {
    const actor = await requireManage(options.authorization, actorOf(request), request, reply);
    if (!actor) return reply;
    const keyId = (request.query as Record<string, string | undefined>)['id'] ?? '';
    try {
      const revoked = await options.governed.revoke(actor, keyId);
      return reply.send(apiKeyView(revoked));
    } catch (error) {
      return replyProblem(reply, request, error);
    }
  });
}
