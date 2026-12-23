import { repositoryProtocol } from '@keeco/plugins/composition/repository-protocols';
import { createHash, randomBytes } from 'node:crypto';
import { readFileSync, statSync } from 'node:fs';
import type { FastifyInstance, FastifyRequest } from 'fastify';
import { z } from 'zod';
import { DNSAddressResolver } from '@keeco/websearch';
import { newEntityId } from '@keeco/ids';
import {
  authorizationResultPage,
  ConnectorInvokeError,
  type ConnectionOperations,
  type ConnectionView
} from '@keeco/connections';
import type { RemoteRepositoryPage } from '@keeco/contracts';
import {
  createRepositoryHostingApi,
  exchangeRepositoryOAuth,
  githubInstalledRepositories,
  invokeRepositoryRead,
  repositoryOAuthAccount,
  repositoryOAuthMode,
  type AuthorizedRepository,
  type RepositoryAccess,
  type RepositoryHostingOptions,
  type RepositoryOAuthApp,
  type RepositoryOAuthTokens
} from '@keeco/repository-hosting';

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

const providers = ['github', 'gitee'] as const;
type Provider = (typeof providers)[number];
type Actor = { tenantId: string; userId: string };
export type RepositoryOAuthConfig = RepositoryOAuthApp;
export type RepositoryOAuthOptions = {
  prepareConnection?: (request: FastifyRequest, actor: Actor, provider: string) => Promise<void>;
  configs?: Partial<Record<Provider, RepositoryOAuthConfig>>;
  hosting?: Partial<
    Record<Provider, Pick<RepositoryHostingOptions, 'transport' | 'resolveAddresses'>>
  >;
  exchange?: (
    provider: Provider,
    config: RepositoryOAuthConfig,
    code: string,
    verifier: string
  ) => Promise<RepositoryOAuthTokens | string>;
  now?: () => number;
};
type Attempt = {
  actor: Actor;
  owner: Awaited<ReturnType<ConnectionOperations['authorizationOwner']>>;
  provider: Provider;
  state: string;
  verifier: string;
  expiresAt: number;
  phase:
    | 'pending'
    | 'exchanging'
    | 'installation'
    | 'selection'
    | 'ready'
    | 'saving'
    | 'connected'
    | 'failed';
  url: string;
  connectionId?: string;
  reservedConnectionId: string;
  tokens?: RepositoryOAuthTokens;
  candidates?: Map<string, AuthorizedRepository>;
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
      .strictObject({
        github: provider
          .extend({
            githubAppSlug: z
              .string()
              .regex(/^[a-z0-9][a-z0-9-]{0,99}$/)
              .optional()
          })
          .optional(),
        gitee: provider.optional()
      })
      .parse(JSON.parse(readFileSync(filename, 'utf8')));
    for (const key of providers)
      if (result[key] && !validConfig(result[key], key)) throw new Error('configuration');
    return {
      ...(result.github && { github: result.github }),
      ...(result.gitee && { gitee: result.gitee })
    };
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

/** Callback exchanges only. The original authenticated app must finish before a credential is saved. */
export function registerRepositoryAuthorization(
  app: FastifyInstance,
  connections: ConnectionOperations,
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
    delete attempt.tokens;
    attempt.candidates?.clear();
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
    const protocol = repositoryProtocol(provider);
    const config = configs[provider];
    const mode = repositoryOAuthMode(provider, config);
    const providerApi = createRepositoryHostingApi(protocol, options.hosting?.[provider]);
    const installationUrl =
      mode === 'github-app'
        ? `https://github.com/apps/${config?.githubAppSlug}/installations/new`
        : undefined;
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
          validConfig(config, provider) &&
          connections.catalog().some((item) => item.connectorId === provider),
        title: protocol.title,
        authorizationEndpoint: protocol.authorization.authorize,
        permissionSummary:
          mode === 'github-app'
            ? '访问你在 GitHub 安装时授予此应用的仓库。'
            : protocol.authorization.summary,
        mode,
        installationUrl,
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
          z.strictObject({ action: z.literal('check-installation'), attemptId: z.string() }),
          z.strictObject({
            action: z.literal('repository-page'),
            attemptId: z.string(),
            page: z.number().int().min(1).max(10_000)
          }),
          z.strictObject({
            action: z.literal('complete'),
            attemptId: z.string().optional(),
            repositoryIds: z
              .array(z.string().regex(/^[0-9]{1,32}$/))
              .max(1000)
              .optional()
          })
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
      if (input.data.action !== 'start') {
        if (previous && !(await stillOwned(previous))) {
          if (attempts.get(id) === previous) remove(previous);
          throw failure(409, '授权账号已变化，请重新授权。');
        }
        if (attempts.get(id) !== previous) throw failure(409, '授权请求已变化，请重新授权。');
        if (input.data.action === 'check-installation') {
          if (mode !== 'github-app' || previous?.phase !== 'installation' || !previous.tokens)
            throw failure(409, '授权已失效，请重新授权。');
          const result = await checkGithubInstallation(previous, previous.tokens, 'installation');
          if (result.error) return reply.code(result.statusCode).send({ error: result.error });
          return result;
        }
        if (input.data.action === 'repository-page') {
          if (mode !== 'gitee-selection' || previous?.phase !== 'selection' || !previous.tokens)
            throw failure(409, '授权已失效，请重新授权。');
          const token = previous.tokens.accessToken;
          const page = input.data.page;
          const result = (await readPlatform(() =>
            invokeRepositoryRead(protocol, 'repositories', { page }, (url) =>
              providerApi.get(token, url, AbortSignal.timeout(20_000))
            )
          )) as unknown as RemoteRepositoryPage;
          await checkLive(previous, 'selection');
          for (const { externalId, owner, name } of result.repositories) {
            if (!previous.candidates?.has(externalId) && (previous.candidates?.size ?? 0) >= 30_000)
              throw failure(400, '仓库数量超过本次授权可选择的范围。');
            (previous.candidates ??= new Map()).set(externalId, { externalId, owner, name });
          }
          return result;
        }
        if (previous?.phase === 'connected') return { connection: previous.connection };
        if (
          !previous ||
          previous.phase !== (mode === 'gitee-selection' ? 'selection' : 'ready') ||
          !previous.tokens ||
          !config
        )
          throw failure(409, '授权已失效，请重新授权。');
        let access: RepositoryAccess | undefined;
        if (mode === 'gitee-selection') {
          const ids = input.data.repositoryIds;
          if (!ids || (!ids.length && !previous.connectionId))
            throw failure(400, '请至少选择一个仓库。');
          const selected = [...new Set(ids)].map((id) => previous.candidates?.get(id));
          if (!selected.every((repo): repo is AuthorizedRepository => repo !== undefined))
            throw failure(400, '仓库选择已变化，请刷新列表后重试。');
          access = { kind: mode, repositories: selected };
        } else if (mode === 'github-app') {
          access = { kind: mode };
        }
        previous.phase = 'saving';
        try {
          if (mode === 'github-app') {
            const result = await checkGithubInstallation(previous, previous.tokens, 'saving');
            if (result.error) return reply.code(result.statusCode).send({ error: result.error });
            if (!result.installed)
              return reply.code(409).send({
                error: {
                  code: 'repository_installation_required',
                  message: '请先在 GitHub 为此应用选择仓库。'
                }
              });
          }
          const account = repositoryOAuthAccount(
            { clientId: config.clientId, tokens: previous.tokens, ...(access && { access }) },
            ['repositories', 'repository', 'branches']
          );
          const connection = previous.connectionId
            ? await connections.updateCredential(
                actor.tenantId,
                actor.userId,
                previous.connectionId,
                account,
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
                reservedConnectionId: previous.reservedConnectionId,
                account
              });
          previous.connection = connection;
          previous.phase = 'connected';
          delete previous.tokens;
          previous.candidates?.clear();
          return { connection };
        } catch (error) {
          if (
            mode === 'gitee-selection' &&
            error instanceof ConnectorInvokeError &&
            ['repository_rate_limited', 'repository_unavailable', 'repository_dns_failed'].includes(
              error.code
            )
          ) {
            previous.phase = 'selection';
            throw failure(502, error.message);
          }
          previous.phase = 'failed';
          delete previous.tokens;
          previous.candidates?.clear();
          previous.error =
            (error as { code?: string }).code === 'repository_account_mismatch'
              ? '网页授权的账号与原连接不一致，请使用原账号重新授权。'
              : '连接未保存，请重新授权。';
          throw failure(400, previous.error);
        }
      }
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
      await options.prepareConnection?.(request, actor, provider);
      const state = randomBytes(32).toString('base64url'),
        verifier = randomBytes(32).toString('base64url');
      const url = new URL(protocol.authorization.authorize);
      for (const [name, value] of Object.entries({
        client_id: config.clientId,
        redirect_uri: config.redirectUri,
        response_type: 'code',
        ...(mode !== 'github-app' && { scope: protocol.authorization.scope }),
        state
      }))
        url.searchParams.set(name, value);
      if (protocol.authorization.pkce) {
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
        reservedConnectionId: newEntityId(),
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
        reply.headers({
          'cache-control': 'no-store',
          'referrer-policy': 'no-referrer',
          'content-security-policy': "default-src 'none'; frame-ancestors 'none'",
          'x-content-type-options': 'nosniff'
        });
        expire();
        const resultPage = (code: number, ...args: Parameters<typeof authorizationResultPage>) => {
          const page = authorizationResultPage(...args);
          return reply
            .code(code)
            .header('content-security-policy', page.csp)
            .type('text/html')
            .send(page.html);
        };
        const name = protocol.title;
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
            const result = options.exchange
              ? await options.exchange(provider, config!, input.data.code, attempt.verifier)
              : await exchangeRepositoryOAuth(protocol, config!, input.data.code, attempt.verifier);
            const tokens = typeof result === 'string' ? { accessToken: result } : result;
            await checkLive(attempt, 'exchanging');
            attempt.tokens = tokens;
            if (mode === 'github-app') {
              const check = await checkGithubInstallation(attempt, tokens, 'exchanging');
              if (check.error) {
                if (check.statusCode === 409)
                  return resultPage(400, 'error', `${name} 授权未完成`, check.error.message);
                return resultPage(
                  200,
                  'neutral',
                  `${name} 授权已确认`,
                  `暂时无法确认仓库权限。${check.error.message} KeeCo 会自动重试。`
                );
              }
              // Only a verified empty result should move the OAuth tab to GitHub's installation page.
              if (!check.installed && installationUrl) return reply.redirect(installationUrl, 303);
            } else {
              attempt.phase = mode === 'gitee-selection' ? 'selection' : 'ready';
            }
            return resultPage(
              200,
              'success',
              `${name} 授权已确认`,
              mode === 'gitee-selection'
                ? '请返回 KeeCo，选择允许访问的 Gitee 仓库。'
                : 'KeeCo 会自动完成连接，你可以关闭此页。'
            );
          } catch {
            if (attempts.get(key(attempt.actor, provider)) === attempt) {
              attempt.phase = 'failed';
              delete attempt.tokens;
              attempt.error = '平台授权未完成，请重新授权。';
            }
            if (input.success && input.data.error === 'access_denied')
              return resultPage(
                400,
                'cancelled',
                `${name} 授权已取消`,
                '你可以随时在 KeeCo 中重新连接。'
              );
            return resultPage(400, 'error', `${name} 授权未完成`, '请返回 KeeCo，重新发起授权。');
          }
        }
        return resultPage(
          400,
          'neutral',
          `${name} 授权链接已失效`,
          '请返回 KeeCo 查看连接状态或重新授权。'
        );
      }
    );

    async function checkLive(attempt: Attempt, phase: Attempt['phase']) {
      if (
        !(await stillOwned(attempt)) ||
        attempts.get(key(attempt.actor, provider)) !== attempt ||
        attempt.expiresAt <= now() ||
        attempt.phase !== phase
      )
        throw failure(409, '授权请求已变化，请重新授权。');
    }

    async function readPlatform<T>(fn: () => Promise<T>): Promise<T> {
      try {
        return await fn();
      } catch (error) {
        if (error instanceof ConnectorInvokeError)
          throw failure(error.tokenExpired ? 409 : 502, error.message);
        throw failure(502, '无法读取平台仓库，请稍后重试。');
      }
    }

    async function checkGithubInstallation(
      attempt: Attempt,
      tokens: RepositoryOAuthTokens,
      phase: 'exchanging' | 'installation' | 'saving'
    ) {
      let installed = false;
      try {
        const signal = AbortSignal.timeout(20_000);
        for await (const _repo of githubInstalledRepositories(protocol, (url) =>
          providerApi.get(tokens.accessToken, url, signal)
        )) {
          installed = true;
          break;
        }
      } catch (cause) {
        await checkLive(attempt, phase);
        const error = cause instanceof ConnectorInvokeError ? cause : undefined;
        if (error?.tokenExpired) {
          attempt.phase = 'failed';
          delete attempt.tokens;
          attempt.error = 'GitHub 授权已失效，请重新授权。';
        } else {
          attempt.phase = 'installation';
          attempt.error =
            error &&
            [
              'repository_dns_failed',
              'repository_rate_limited',
              'repository_access_denied'
            ].includes(error.code)
              ? error.message
              : '无法连接 GitHub 仓库服务，请稍后重试。';
        }
        return {
          statusCode: error?.tokenExpired ? 409 : 502,
          error: { code: error?.code ?? 'repository_unavailable', message: attempt.error }
        };
      }
      await checkLive(attempt, phase);
      delete attempt.error;
      attempt.phase = installed ? (phase === 'saving' ? 'saving' : 'ready') : 'installation';
      return { installed };
    }
  }
}
