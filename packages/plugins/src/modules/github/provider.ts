import { githubRepositoryProtocol } from './protocol.js';
import type { Plugin } from '@keeco/cordis';
import {
  adaptLegacyConnector,
  createPublicHttpsTransport,
  type ProviderDefinition
} from '@keeco/connections';
import {
  createRepositoryHostingConnector,
  injectUnmanagedRepositoryCredential,
  repositoryOAuthMode,
  type RepositoryHostingOptions
} from '@keeco/repository-hosting';
import { createGithubRepositoryPlugin } from './repository.js';

/**
 * `@keeco/plugins/github`（§12）。
 * 提供方清单、原生只读仓库条目与尚待迁移的兼容宿主操作。
 */

export function githubProviderDefinition(
  options: Pick<RepositoryHostingOptions, 'resolveAddresses'> & { productClientId?: string } = {}
): ProviderDefinition {
  return {
    id: 'github',
    title: 'GitHub',
    appTypes: ['product', 'enterprise', 'personal'],
    clientTypes: ['public', 'confidential'],
    authMethods: ['device-code', 'oauth-pkce', 'secret-input'],
    redirectPolicy: 'manual',
    transport: createPublicHttpsTransport(options),
    scopes: {
      repo: { title: '仓库（含私有仓库读写）', dataClasses: ['external-write'] },
      'read:user': { title: '读取用户资料', dataClasses: ['personal-read'] },
      'read:org': { title: '读取组织信息', dataClasses: ['enterprise-read'] },
      workflow: { title: '工作流文件读写', dataClasses: ['external-write'] }
    },
    endpoints: {
      authorize: 'https://github.com/login/oauth/authorize',
      token: 'https://github.com/login/oauth/access_token',
      deviceCode: 'https://github.com/login/device/code',
      origins: ['https://github.com', 'https://api.github.com']
    },
    ...(options.productClientId
      ? { productApp: { clientId: options.productClientId, clientType: 'public' as const } }
      : {}),
    hooks: {
      injectCredential: injectUnmanagedRepositoryCredential,
      async refresh({ credential, app, grantedScopes, fetch }) {
        if (!credential || typeof credential !== 'object' || !app) return { kind: 'unavailable' };
        const old = credential as Record<string, unknown>;
        const refreshToken = old['refreshToken'];
        if (typeof refreshToken !== 'string' || !refreshToken) return { kind: 'unavailable' };
        if (typeof old['refreshExpiresAt'] === 'number' && old['refreshExpiresAt'] <= Date.now())
          return { kind: 'expired' };
        const params = new URLSearchParams({
          grant_type: 'refresh_token',
          refresh_token: refreshToken,
          client_id: app.clientId
        });
        if (app.clientSecret) params.set('client_secret', app.clientSecret);
        const response = await fetch('https://github.com/login/oauth/access_token', {
          method: 'POST',
          headers: {
            accept: 'application/json',
            'content-type': 'application/x-www-form-urlencoded'
          },
          body: params.toString()
        });
        if (response.status >= 500 || response.status === 429)
          throw new Error('GitHub token refresh unavailable');
        const body = (await response.json()) as Record<string, unknown>;
        if (body['error'] === 'bad_refresh_token' || body['error'] === 'invalid_grant')
          return { kind: 'expired' };
        if (
          !response.ok ||
          typeof body['access_token'] !== 'string' ||
          !body['access_token'] ||
          typeof body['refresh_token'] !== 'string' ||
          !body['refresh_token']
        )
          throw new Error('GitHub token refresh unavailable');
        const expiresIn = body['expires_in'];
        const refreshExpiresIn = body['refresh_token_expires_in'];
        const now = Date.now();
        const expiresAt = now + Number(expiresIn) * 1000;
        const refreshExpiresAt = now + Number(refreshExpiresIn) * 1000;
        const expiresDate = new Date(expiresAt);
        const refreshExpiresDate = new Date(refreshExpiresAt);
        if (
          typeof expiresIn !== 'number' ||
          !Number.isFinite(expiresIn) ||
          expiresIn <= 0 ||
          typeof refreshExpiresIn !== 'number' ||
          !Number.isFinite(refreshExpiresIn) ||
          refreshExpiresIn <= 0 ||
          Number.isNaN(expiresDate.getTime()) ||
          Number.isNaN(refreshExpiresDate.getTime())
        )
          throw new Error('GitHub token refresh unavailable');
        return {
          kind: 'refreshed',
          credential: {
            ...old,
            token: body['access_token'],
            refreshToken: body['refresh_token'],
            refreshExpiresAt
          },
          grantedScopes:
            typeof body['scope'] === 'string'
              ? body['scope'].split(/[ ,]+/).filter(Boolean)
              : [...grantedScopes],
          expiresAt: expiresDate.toISOString()
        };
      },
      async accountInfo(fetch) {
        const response = await fetch('https://api.github.com/user', {
          headers: {
            accept: 'application/vnd.github+json',
            'user-agent': 'KeeCo',
            'x-github-api-version': '2022-11-28'
          }
        });
        if (!response.ok) throw new Error(`github user endpoint returned ${response.status}`);
        const data = (await response.json()) as {
          id?: unknown;
          login?: unknown;
          name?: unknown;
        };
        if (!data || typeof data.login !== 'string' || !data.login)
          throw new Error('github user endpoint returned no login');
        // 数字 id 是稳定主体（登录名可改）；login 作展示标签。
        if (typeof data.id !== 'number' || !Number.isSafeInteger(data.id) || data.id <= 0)
          throw new Error('github user endpoint returned no stable account id');
        return { subject: String(data.id), label: data.login };
      },
      buildCredential(credential, info) {
        // 过渡桥：旧仓库连接器期望 {provider, token, login, externalAccountId}。
        const token =
          (typeof credential['access_token'] === 'string' && credential['access_token']) ||
          (typeof credential['token'] === 'string' && credential['token']) ||
          '';
        if (!token) throw new Error('github 授权结果缺少访问令牌');
        return {
          provider: 'github',
          token,
          login: info.label,
          externalAccountId: info.subject,
          ...(typeof credential['refresh_token'] === 'string' && credential['refresh_token']
            ? { refreshToken: credential['refresh_token'] }
            : {}),
          ...(typeof credential['refresh_token_expires_in'] === 'number' &&
          Number.isFinite(credential['refresh_token_expires_in']) &&
          credential['refresh_token_expires_in'] > 0
            ? { refreshExpiresAt: Date.now() + credential['refresh_token_expires_in'] * 1000 }
            : {})
        };
      }
    }
  };
}

export function createGithubProviderPlugin(
  options: RepositoryHostingOptions & { productClientId?: string } = {}
): Plugin.Object {
  const adapter = createRepositoryHostingConnector(githubRepositoryProtocol, options);
  return {
    name: '@keeco/plugins/github',
    inject: ['connections'],
    async apply(ctx) {
      // 旧路径（封存派发经 ConnectionsService）保持不变。
      ctx.connections.register(adapter);
      // 新模型清单面：provider 声明 + 过渡桥连接器。
      ctx.connections.provider(githubProviderDefinition(options));
      ctx.connections.connector(adaptLegacyConnector(adapter, { provider: 'github' }));
      // Managed authorization stays on the adapter that checks the installation
      // on each repository request, including legacy agent operation bindings.
      if (!repositoryOAuthMode('github', options.oauth))
        await ctx.plugin(createGithubRepositoryPlugin());
    }
  };
}
