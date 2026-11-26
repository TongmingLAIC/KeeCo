import { githubRepositoryProtocol } from './protocol.js';
import type { Plugin } from '@keeco/cordis';
import { createRepositoryReadConnector } from '@keeco/repository-hosting';

export function createGithubRepositoryPlugin(): Plugin.Object {
  return {
    name: '@keeco/plugins/github/repository',
    inject: ['connections'],
    apply(ctx) {
      ctx.connections.connector(createRepositoryReadConnector(githubRepositoryProtocol));
    }
  };
}
