import {
  repositoryProtocols,
  repositoryProtocol
} from '@keeco/plugins/composition/repository-protocols';
import { createHash, randomBytes } from 'node:crypto';
import { readFileSync, statSync } from 'node:fs';
import type { FastifyInstance, FastifyRequest } from 'fastify';
import { z } from 'zod';
import { DNSAddressResolver } from '@keeco/websearch';
import type { ConnectionsService, ConnectionView } from '@keeco/connections';

export function repositoryDnsOptions(servers: readonly string[] | undefined) {
  if (!servers?.length) return {};
  const resolver = new DNSAddressResolver(servers);
  return {
    async resolveAddresses(hostname: string) {
      const addresses = await resolver.resolve(hostname, AbortSignal.timeout(5000));
      return addresses.map((address) => ({ address }));
    }
  };
}

const providers = repositoryProtocols.map((entry) => entry.id);
type Provider = (typeof providers)[number];
type Actor = { tenantId: string; userId: string };
export type RepositoryOAuthConfig = { clientId: string; clientSecret: string; redirectUri: string };
export type RepositoryOAuthOptions = {
  configs?: Partial<Record<Provider, RepositoryOAuthConfig>>;
  exchange?: (
    provider: Provider,
    config: RepositoryOAuthConfig,
    code: string,
    verifier: string
  ) => Promise<string>;
  now?: () => number;
};
type Attempt = {
  actor: Actor;
  owner: Awaited<ReturnType<ConnectionsService['authorizationOwner']>>;
  provider: Provider;
  state: string;
  verifier: string;
  expiresAt: number;
  phase: 'pending' | 'exchanging' | 'ready' | 'saving' | 'connected' | 'failed';
  url: string;
  connectionId?: string;
  token?: string;
  connection?: ConnectionView;
  error?: string;
};
const failure = (statusCode: number, message: string) =>
  Object.assign(new Error(message), { statusCode });
/** Startup-only reference to an OS-managed credential, never bundled into clients. */
export function loadRepositoryOAuthFile(
  filename: string | null | undefined
): Partial<Record<Provider, RepositoryOAuthConfig>> {
  if (!filename) return {};
  try {
    const info = statSync(filename);
    if (!info.isFile() || info.size > 16384 || (info.mode & 0o077) !== 0)
      throw new Error('permissions');
    const provider = z.strictObject({
      clientId: z.string().min(1),
      clientSecret: z.string().min(1),
      redirectUri: z.string().url()
    });
    const result = z
      .strictObject(Object.fromEntries(providers.map((id) => [id, provider.optional()])))
      .parse(JSON.parse(readFileSync(filename, 'utf8')));
    for (const key of providers)
      if (result[key] && !validConfig(result[key], key)) throw new Error('configuration');
    return Object.fromEntries(
      Object.entries(result).filter(
        (entry): entry is [string, RepositoryOAuthConfig] => entry[1] !== undefined
      )
    );
  } catch {
    throw new Error(
      'Repository authorization credentials unavailable or invalid; values are not logged.'
    );
  }
}
function validConfig(
  config: RepositoryOAuthConfig | undefined,
  provider: Provider
): config is RepositoryOAuthConfig {
  if (!config?.clientId || !config.clientSecret) return false;
  try {
    const url = new URL(config.redirectUri);
    return (
      (url.protocol === 'https:' ||
        (url.protocol === 'http:' && ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname))) &&
      !url.username &&
      !url.password &&
      !url.hash &&
      !url.search &&
      url.pathname === `/integrations/connections/${provider}/callback`
    );
  } catch {
    return false;
  }
}
async function exchange(
  provider: Provider,
  config: RepositoryOAuthConfig,
  code: string,
  verifier: string
): Promise<string> {
  const body = new URLSearchParams({
    client_id: config.clientId,
    client_secret: config.clientSecret,
    redirect_uri: config.redirectUri,
    code,
    grant_type: 'authorization_code'
  });
  if (repositoryProtocol(provider).authorization.pkce) body.set('code_verifier', verifier);
  const response = await fetch(repositoryProtocol(provider).authorization.token, {
    method: 'POST',
    headers: { accept: 'application/json', 'content-type': 'application/x-www-form-urlencoded' },
    body,
    redirect: 'error',
    signal: AbortSignal.timeout(20_000)
  });
  if (!response.ok) {
    await response.body?.cancel();
    throw failure(502, '平台授权未完成，请重新授权。');
  }
  const reader = response.body?.getReader();
  if (!reader) throw failure(502, '平台未返回授权结果。');
  const parts: Uint8Array[] = [];
  let size = 0;
  try {
    while (true) {
      const next = await reader.read();
      if (next.done) break;
      size += next.value.length;
      if (size > 65536) throw failure(502, '平台授权结果无效。');
      parts.push(next.value);
    }
  } finally {
    await reader.cancel();
  }
  const result = JSON.parse(Buffer.concat(parts).toString('utf8')) as Record<string, unknown>;
  if (
    typeof result.access_token !== 'string' ||
    result.access_token.length < 8 ||
    result.access_token.length > 4096 ||
    /\s/.test(result.access_token)
  )
    throw failure(502, '平台未授予访问权限，请重新授权。');
  return result.access_token;
}

/** Callback exchanges only. The original authenticated app must finish before a credential is saved. */
export function registerRepositoryAuthorization(
  app: FastifyInstance,
  connections: ConnectionsService,
  resolveActor: (request: FastifyRequest) => Actor | null,
  options: RepositoryOAuthOptions = {}
) {
  const configs = options.configs ?? {},
    now = options.now ?? Date.now;
  const attempts = new Map<string, Attempt>();
  const states = new Map<string, Attempt>();
  const key = (actor: Actor, provider: Provider) =>
    JSON.stringify([actor.tenantId, actor.userId, provider]);
  const stillOwned = async (attempt: Attempt) => {
    const current = await connections.authorizationOwner(
      attempt.actor.tenantId,
      attempt.actor.userId
    );
    return (
      current.ownerId === attempt.owner.ownerId && current.accountId === attempt.owner.accountId
    );
  };
  const remove = (attempt: Attempt) => {
    states.delete(attempt.state);
    delete attempt.token;
    attempts.delete(key(attempt.actor, attempt.provider));
  };
  const expire = () => {
    for (const attempt of attempts.values())
      if (attempt.expiresAt <= now() && attempt.phase !== 'saving') remove(attempt);
  };
  const timer = setInterval(expire, 30_000);
  timer.unref();
  app.addHook('onClose', async () => {
    clearInterval(timer);
    for (const attempt of attempts.values()) remove(attempt);
  });
  const actorFor = (request: FastifyRequest) => {
    const actor = resolveActor(request);
    if (!actor) throw failure(401, '请重新登录后授权。');
    return actor;
  };
  const requireOrigin = (request: FastifyRequest) => {
    try {
      const origin = new URL(request.headers.origin ?? '');
      if (['http:', 'https:'].includes(origin.protocol) && origin.host === request.headers.host)
        return;
    } catch {
      /* refuse */
    }
    throw failure(403, '需要有效应用来源。');
  };
  for (const provider of providers) {
    const path = `/api/v1/connectors/${provider}/authorization`;
    app.get(path, async (request, reply) => {
      reply.header('cache-control', 'no-store');
      const actor = actorFor(request);
      expire();
      const saved = attempts.get(key(actor, provider));
      const attempt =
        saved && (await stillOwned(saved)) && attempts.get(key(actor, provider)) === saved
          ? saved
          : undefined;
      return {
        available:
          validConfig(configs[provider], provider) &&
          connections.catalog().some((item) => item.connectorId === provider),
        title: repositoryProtocol(provider).title,
        authorizationEndpoint: repositoryProtocol(provider).authorization.authorize,
        permissionSummary: repositoryProtocol(provider).authorization.summary,
        phase: attempt?.phase ?? 'idle',
        attemptId: attempt?.state,
        connectionId: attempt?.connectionId,
        authorizeUrl: attempt?.phase === 'pending' ? attempt.url : undefined,
        connection: attempt?.connection,
        error: attempt?.error
      };
    });
    app.post(path, { logLevel: 'silent' }, async (request, reply) => {
      reply.header('cache-control', 'no-store');
      requireOrigin(request);
      const actor = actorFor(request),
        id = key(actor, provider);
      const input = z
        .discriminatedUnion('action', [
          z.strictObject({
            action: z.literal('start'),
            connectionId: z.string().uuidv7().optional()
          }),
          z.strictObject({ action: z.literal('cancel'), attemptId: z.string().optional() }),
          z.strictObject({ action: z.literal('complete'), attemptId: z.string().optional() })
        ])
        .safeParse(request.body);
      if (!input.success) throw failure(400, '授权请求无效。');
      expire();
      const previous = attempts.get(id);
      if (input.data.action !== 'start' && previous && input.data.attemptId !== previous.state)
        throw failure(409, '授权请求已变化，请重新授权。');
      if (previous?.phase === 'saving') throw failure(409, '连接正在保存，请稍候。');
      if (input.data.action === 'cancel') {
        if (previous) remove(previous);
        return { cancelled: true };
      }
      if (input.data.action === 'complete') {
        if (previous && !(await stillOwned(previous))) {
          if (attempts.get(id) === previous) remove(previous);
          throw failure(409, '授权账号已变化，请重新授权。');
        }
        if (attempts.get(id) !== previous) throw failure(409, '授权请求已变化，请重新授权。');
        if (previous?.phase === 'connected') return { connection: previous.connection };
        if (!previous || previous.phase !== 'ready' || !previous.token)
          throw failure(409, '授权已失效，请重新授权。');
        previous.phase = 'saving';
        try {
          const connection = previous.connectionId
            ? await connections.updateCredential(
                actor.tenantId,
                actor.userId,
                previous.connectionId,
                { accessToken: previous.token },
                'oauth',
                previous.owner
              )
            : await connections.connect({
                ...actor,
                connectorId: provider,
                ...(previous.owner.ownerId !== undefined
                  ? { expectedOwnerId: previous.owner.ownerId }
                  : { expectedAccountId: previous.owner.accountId }),
                authorizationMethod: 'oauth',
                visibility: 'personal',
                account: {
                  accessToken: previous.token,
                  operations: ['repositories', 'repository', 'branches']
                }
              });
          previous.connection = connection;
          previous.phase = 'connected';
          delete previous.token;
          return { connection };
        } catch (error) {
          previous.phase = 'failed';
          delete previous.token;
          previous.error =
            (error as { code?: string }).code === 'repository_account_mismatch'
              ? '网页授权的账号与原连接不一致，请使用原账号重新授权。'
              : '连接未保存，请重新授权。';
          throw failure(400, previous.error);
        }
      }
      const config = configs[provider];
      if (
        !validConfig(config, provider) ||
        !connections.catalog().some((item) => item.connectorId === provider)
      )
        throw failure(503, '此服务的网页授权尚未启用。');
      const connectionId = input.data.connectionId;
      if (connectionId) {
        const rows = await connections.listServices(actor.tenantId, actor.userId);
        if (
          !rows.some(
            (item) =>
              item.connectionId === connectionId &&
              item.connectorId === provider &&
              item.status !== 'revoked'
          )
        )
          throw failure(403, '此连接不可重新授权。');
      }
      if (attempts.size >= 1000 && !previous) throw failure(503, '授权请求繁忙，请稍后重试。');
      const state = randomBytes(32).toString('base64url'),
        verifier = randomBytes(32).toString('base64url');
      const url = new URL(repositoryProtocol(provider).authorization.authorize);
      for (const [name, value] of Object.entries({
        client_id: config.clientId,
        redirect_uri: config.redirectUri,
        response_type: 'code',
        scope: repositoryProtocol(provider).authorization.scope,
        state
      }))
        url.searchParams.set(name, value);
      if (repositoryProtocol(provider).authorization.pkce) {
        url.searchParams.set(
          'code_challenge',
          createHash('sha256').update(verifier).digest('base64url')
        );
        url.searchParams.set('code_challenge_method', 'S256');
        url.searchParams.set('prompt', 'select_account');
      }
      const owner = await connections.authorizationOwner(actor.tenantId, actor.userId);
      const attempt: Attempt = {
        actor,
        owner,
        provider,
        state,
        verifier,
        expiresAt: now() + 10 * 60_000,
        phase: 'pending',
        url: url.href,
        ...(input.data.connectionId ? { connectionId: input.data.connectionId } : {})
      };
      const superseded = attempts.get(id);
      if (superseded?.phase === 'saving') throw failure(409, '连接正在保存，请稍候。');
      if (superseded) remove(superseded);
      attempts.set(id, attempt);
      states.set(state, attempt);
      return { authorizeUrl: attempt.url, attemptId: attempt.state };
    });
    app.get(
      `/integrations/connections/${provider}/callback`,
      { logLevel: 'silent' },
      async (request, reply) => {
        expire();
        let success = false;
        const input = z
          .object({
            state: z.string().min(32).max(128),
            code: z.string().min(1).max(2048).optional(),
            error: z.string().max(256).optional()
          })
          .safeParse(request.query);
        const attempt = input.success ? states.get(input.data.state) : undefined;
        if (attempt?.provider === provider && attempt.phase === 'pending') {
          states.delete(attempt.state);
          attempt.phase = 'exchanging';
          try {
            if (!input.success || input.data.error || !input.data.code)
              throw failure(400, '授权已取消，请重新授权。');
            const token = await (options.exchange ?? exchange)(
              provider,
              configs[provider]!,
              input.data.code,
              attempt.verifier
            );
            if (
              attempts.get(key(attempt.actor, provider)) !== attempt ||
              attempt.expiresAt <= now()
            )
              throw failure(400, '授权已失效。');
            attempt.token = token;
            attempt.phase = 'ready';
            success = true;
          } catch {
            if (attempts.get(key(attempt.actor, provider)) === attempt) {
              attempt.phase = 'failed';
              attempt.error = '平台授权未完成，请重新授权。';
            }
          }
        }
        return reply
          .code(success ? 200 : 400)
          .headers({
            'cache-control': 'no-store',
            'referrer-policy': 'no-referrer',
            'content-security-policy': "default-src 'none'; frame-ancestors 'none'",
            'x-content-type-options': 'nosniff'
          })
          .type('text/html')
          .send(
            `<!doctype html><html lang="zh-CN"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>账号授权</title><h1>${success ? '平台授权已确认' : '授权未完成'}</h1><p>${success ? '返回 KeeCo 完成连接。' : '请返回 KeeCo 重新授权。'}</p></html>`
          );
      }
    );
  }
}
