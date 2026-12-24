import { giteeRepositoryProtocol } from './protocol.js';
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
import { createGiteeRepositoryPlugin } from './repository.js';

/** `@keeco/plugins/gitee`（§12）。 */
export function giteeProviderDefinition(
  options: Pick<RepositoryHostingOptions, 'resolveAddresses'> = {}
): ProviderDefinition {
  return {
    id: 'gitee',
    title: 'Gitee',
    appTypes: ['product', 'enterprise', 'personal'],
    clientTypes: ['public', 'confidential'],
    authMethods: ['oauth-pkce'],
    redirectPolicy: 'manual',
    transport: createPublicHttpsTransport(options),
    scopes: {
      projects: { title: '仓库读写', dataClasses: ['external-write'] },
      user_info: { title: '读取用户资料', dataClasses: ['personal-read'] }
    },
    endpoints: {
      authorize: 'https://gitee.com/oauth/authorize',
      token: 'https://gitee.com/oauth/token',
      origins: ['https://gitee.com', 'https://api.gitee.com']
    },
    hooks: {
      injectCredential: injectUnmanagedRepositoryCredential,
      async accountInfo(fetch) {
        const response = await fetch('https://gitee.com/api/v5/user');
        if (!response.ok) throw new Error(`gitee user endpoint returned ${response.status}`);
        const data = (await response.json()) as {
          id?: unknown;
          login?: unknown;
          name?: unknown;
        };
        if (!data || typeof data.login !== 'string' || !data.login)
          throw new Error('gitee user endpoint returned no login');
        if (typeof data.id !== 'number' || !Number.isSafeInteger(data.id) || data.id <= 0)
          throw new Error('gitee user endpoint returned no stable account id');
        return { subject: String(data.id), label: data.login };
      },
      buildCredential(credential, info) {
        const token =
          (typeof credential['access_token'] === 'string' && credential['access_token']) ||
          (typeof credential['token'] === 'string' && credential['token']) ||
          '';
        if (!token) throw new Error('gitee 授权结果缺少访问令牌');
        return {
          provider: 'gitee',
          token,
          login: info.label,
          externalAccountId: info.subject
        };
      }
    }
  };
}

export function createGiteeProviderPlugin(options: RepositoryHostingOptions = {}): Plugin.Object {
  const adapter = createRepositoryHostingConnector(giteeRepositoryProtocol, options);
  return {
    name: '@keeco/plugins/gitee',
    inject: ['connections'],
    async apply(ctx) {
      ctx.connections.register(adapter);
      ctx.connections.provider(giteeProviderDefinition(options));
      ctx.connections.connector(
        adaptLegacyConnector(adapter, { provider: 'gitee', sessionAccounts: !!options.oauth })
      );
      // The adapter carries the saved account scope through its Git and HTTP paths.
      if (!repositoryOAuthMode('gitee', options.oauth))
        await ctx.plugin(createGiteeRepositoryPlugin());
    }
  };
}
