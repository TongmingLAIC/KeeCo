import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import type { EnterpriseAuthStore } from './storage/enterprise-auth-store.js';
import type { LoginHostStore } from './storage/login-host-store.js';
type QueryResultRow = Record<string, unknown>;
import { SecretsBox } from '@keeco/secrets';
import {
  loginHostOAuthWire,
  requireLoginHostManager,
  type LoginHostRouteOptions
} from './login-hosts.js';

/**
 * Enterprise authentication settings — the unified /api/v1 convention.
 * Per-tenant SSO provider configuration (SAML/OIDC/LDAP/WeCom/Feishu/DingTalk)
 * with SecretsBox-sealed client secrets (previews only, never plaintext).
 * Test/sync/certificate operations are live network actions against the
 * configured provider; until the provider adapters are composed they answer
 * the honest unavailability codes, never a fabricated success. The platform
 * (center) Feishu OAuth surface is host-scoped configuration for channel
 * integrations.
 */

export interface EnterpriseAuthRouteOptions {
  enterpriseAuth: EnterpriseAuthStore;
  orgSyncProvider?: (tenantId: string, provider: string) => Promise<string | undefined>;
  loginHosts: LoginHostStore;
  secrets: SecretsBox | (() => Promise<SecretsBox>);
  authorizePlatform: LoginHostRouteOptions['authorizePlatform'];
  authorize: (actor: { tenantId: string; userId: string }, permission: string) => Promise<boolean>;
  resolveActor: (request: FastifyRequest) => { tenantId: string; userId: string } | null;
}

const PROVIDERS = new Set(['saml', 'oidc', 'ldap', 'wecom', 'feishu', 'dingtalk']);

function settingsWire(
  row: QueryResultRow,
  box: SecretsBox,
  revealSecret = true
): Record<string, unknown> {
  const sealed = row['client_secret_sealed'];
  const hasSecret = sealed !== null && sealed !== undefined && sealed !== '';
  return {
    id: `${row['tenant_id']}:${row['provider']}`,
    tenantId: row['tenant_id'],
    provider: row['provider'],
    enabled: row['enabled'],
    corpId: row['corp_id'],
    clientId: row['client_id'],
    redirectUri: row['redirect_uri'],
    scope: row['scope'],
    authUrl: row['auth_url'],
    tokenUrl: row['token_url'],
    userInfoUrl: row['user_info_url'],
    extraConfig: row['extra_config'],
    hasClientSecret: hasSecret,
    ...(hasSecret && revealSecret
      ? {
          clientSecretPreview: (() => {
            try {
              const plain = box.decrypt(
                String(sealed),
                new TextEncoder().encode('enterprise-auth-secret')
              );
              return plain.length > 8 ? `${plain.slice(0, 4)}…${plain.slice(-4)}` : '****';
            } catch {
              return '****';
            }
          })()
        }
      : {}),
    createdAt: new Date(String(row['created_at'])).toISOString(),
    updatedAt: new Date(String(row['updated_at'])).toISOString()
  };
}

export function registerEnterpriseAuthRoutes(
  app: FastifyInstance,
  options: EnterpriseAuthRouteOptions
): void {
  const { enterpriseAuth: store, loginHosts, authorize, resolveActor } = options;
  const box = () =>
    typeof options.secrets === 'function' ? options.secrets() : Promise.resolve(options.secrets);
  const defaultHost = () => loginHosts.resolveOAuthHostAlias('local');

  const requirePermission = async (
    request: FastifyRequest,
    permission: string,
    reply: FastifyReply
  ): Promise<{ tenantId: string; userId: string } | null> => {
    const actor = resolveActor(request);
    if (!actor) {
      reply.code(401).send({
        error: { code: 'authentication_required', message: 'Authentication is required.' }
      });
      return null;
    }
    if (!(await authorize(actor, permission))) {
      reply.code(403).send({ error: { code: 'forbidden', message: 'Permission is required.' } });
      return null;
    }
    return actor;
  };

  const providerOf = (request: FastifyRequest): string => {
    const raw = ((request.query as { provider?: string }).provider ?? '').trim();
    if (!PROVIDERS.has(raw)) return '';
    return raw;
  };

  async function bindingView(row: QueryResultRow, revealSecret = true) {
    const provider =
      row.enabled && typeof row.corp_id === 'string' && row.corp_id.trim()
        ? await options.orgSyncProvider?.(String(row.tenant_id), String(row.provider))
        : undefined;
    return {
      ...settingsWire(row, await box(), revealSecret),
      ...(provider && { orgSyncProvider: provider })
    };
  }

  // ---- tenant-surface SSO provider settings ----
  app.get('/api/v1/settings/enterprise-auth', async (request, reply) => {
    const actor = await requirePermission(request, 'workspace.access', reply);
    if (!actor) return reply;
    const canManage = await authorize(actor, 'user.create');
    const rows = await store.list(actor.tenantId);
    return reply.send({
      data: await Promise.all(rows.map((row) => bindingView(row, canManage)))
    });
  });

  app.post('/api/v1/settings/enterprise-auth/update', async (request, reply) => {
    const actor = await requirePermission(request, 'user.create', reply);
    if (!actor) return reply;
    const provider = providerOf(request);
    if (provider === '') {
      return reply
        .code(400)
        .send({ error: { code: 'invalid_provider', message: 'A valid provider is required.' } });
    }
    const body = (request.body ?? {}) as Record<string, unknown>;
    const enabled = body['enabled'] === true;
    const str = (key: string): string | null =>
      typeof body[key] === 'string' ? (body[key] as string) : null;
    const corpId = (str('corpId') ?? '').trim();
    if (enabled && ['feishu', 'dingtalk', 'wecom'].includes(provider) && corpId === '') {
      return reply
        .code(400)
        .send({ error: { code: 'corp_id_required', message: '企业标识不能为空。' } });
    }
    const extraConfig =
      body['extraConfig'] !== null &&
      typeof body['extraConfig'] === 'object' &&
      !Array.isArray(body['extraConfig'])
        ? JSON.stringify(body['extraConfig'])
        : null;
    const clientSecret = str('clientSecret');
    let sealedSecret: string | null = null;
    try {
      if (clientSecret !== null && clientSecret !== '') {
        try {
          sealedSecret = (await box()).encrypt(
            clientSecret,
            new TextEncoder().encode('enterprise-auth-secret')
          );
        } catch (sealError) {
          reply.code(500).send({ error: { code: 'seal_failed', message: String(sealError) } });
          return reply;
        }
      }
      await store.put([
        actor.tenantId,
        provider,
        enabled,
        corpId,
        str('clientId') ?? '',
        sealedSecret,
        str('redirectUri') ?? '',
        str('scope') ?? '',
        str('authUrl') ?? '',
        str('tokenUrl') ?? '',
        str('userInfoUrl') ?? '',
        extraConfig
      ]);
    } catch {
      return reply
        .code(500)
        .send({ error: { code: 'update_failed', message: 'Unable to save provider settings.' } });
    }
    const row = (await store.get(actor.tenantId, provider))!;
    return reply.send(await bindingView(row));
  });

  app.post('/api/v1/settings/enterprise-auth/disable', async (request, reply) => {
    const actor = await requirePermission(request, 'user.create', reply);
    if (!actor) return reply;
    const provider = providerOf(request);
    if (provider === '') {
      return reply
        .code(400)
        .send({ error: { code: 'invalid_provider', message: 'A valid provider is required.' } });
    }
    await store.disable(actor.tenantId, provider);
    const row = await store.get(actor.tenantId, provider);
    if (!row) {
      return reply
        .code(404)
        .send({ error: { code: 'not_found', message: 'Provider settings not found.' } });
    }
    return reply.send(await bindingView(row));
  });

  // ---- live network actions: honest unavailability until adapters land ----
  // Literal registrations (the coverage ledger's static discovery cannot see
  // loop-variable paths).
  const liveUnavailable = async (
    request: FastifyRequest,
    reply: FastifyReply,
    operation: string
  ): Promise<FastifyReply> => {
    const actor = await requirePermission(request, 'user.create', reply);
    if (!actor) return reply;
    if (providerOf(request) === '') {
      return reply
        .code(400)
        .send({ error: { code: 'invalid_provider', message: 'A valid provider is required.' } });
    }
    return reply.code(503).send({
      error: {
        code: 'sso_provider_unavailable',
        message: `The ${operation} requires a live provider adapter; none is composed in this profile.`
      }
    });
  };
  app.post('/api/v1/settings/enterprise-auth/test', async (request, reply) =>
    liveUnavailable(request, reply, 'connection test')
  );
  app.post('/api/v1/settings/enterprise-auth/sync-dry-run', async (request, reply) =>
    liveUnavailable(request, reply, 'organization sync dry-run')
  );
  app.post('/api/v1/settings/enterprise-auth/rotate-certificate', async (request, reply) =>
    liveUnavailable(request, reply, 'certificate rotation')
  );

  // ---- platform (center) Feishu OAuth ----
  app.get('/api/center/v1/settings/enterprise-auth/feishu', async (request, reply) => {
    const actor = await requireLoginHostManager(options, request, reply);
    if (!actor) return reply;
    const row = await loginHosts.getOAuth(await defaultHost(), 'feishu');
    if (!row) {
      // Defaults for an unconfigured host — the wire shape, all-clear secrets.
      return reply.send({
        hostId: await defaultHost(),
        provider: 'feishu',
        enabled: false,
        clientId: '',
        redirectUri: '',
        scope: '',
        authUrl: '',
        tokenUrl: '',
        userInfoUrl: '',
        extraConfig: {},
        hasClientSecret: false,
        hasEventVerificationToken: false,
        hasEventEncryptKey: false,
        messagingEnabled: false
      });
    }
    return reply.send(loginHostOAuthWire(row, await defaultHost(), 'feishu'));
  });

  app.post('/api/center/v1/settings/enterprise-auth/feishu/update', async (request, reply) => {
    const actor = await requireLoginHostManager(options, request, reply);
    if (!actor) return reply;
    const body = (request.body ?? {}) as Record<string, unknown>;
    const enabled = body['enabled'] === true;
    const str = (key: string): string | null =>
      typeof body[key] === 'string' ? (body[key] as string) : null;
    const seal = async (value: string | null): Promise<string | null> =>
      value !== null && value !== ''
        ? (await box()).encrypt(value, new TextEncoder().encode('platform-oauth-secret'))
        : null;
    await loginHosts.putOAuth([
      await defaultHost(),
      'feishu',
      enabled,
      str('clientId') ?? '',
      await seal(str('clientSecret')),
      await seal(str('eventVerificationToken')),
      await seal(str('eventEncryptKey')),
      body['messagingEnabled'] === true,
      str('redirectUri') ?? '',
      str('scope') ?? '',
      str('authUrl') ?? '',
      str('tokenUrl') ?? '',
      str('userInfoUrl') ?? '',
      body['extraConfig'] !== null &&
      typeof body['extraConfig'] === 'object' &&
      !Array.isArray(body['extraConfig'])
        ? JSON.stringify(body['extraConfig'])
        : '{}'
    ]);
    const row = (await loginHosts.getOAuth(await defaultHost(), 'feishu'))!;
    return reply.send(loginHostOAuthWire(row, await defaultHost(), 'feishu'));
  });
}
