import { githubRepositoryProtocol } from './protocol.js';
import type { Plugin } from '@keeco/cordis';
import { mountAccountProvider } from '@keeco/connections';
import { createRepositoryReadConnector } from '@keeco/repository-hosting';

export function createGithubRepositoryPlugin(): Plugin.Object {
  return {
    name: '@keeco/plugins/github/repository',
    inject: ['connections'],
    apply(ctx) {
      mountAccountProvider(ctx, 'github', [
        createRepositoryReadConnector(githubRepositoryProtocol)
      ]);
    }
  };
}
