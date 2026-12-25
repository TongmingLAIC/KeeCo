import { giteeRepositoryProtocol } from './protocol.js';
import type { Plugin } from '@keeco/cordis';
import { mountAccountProvider } from '@keeco/connections';
import { createRepositoryReadConnector } from '@keeco/repository-hosting';

export function createGiteeRepositoryPlugin(): Plugin.Object {
  return {
    name: '@keeco/plugins/gitee/repository',
    inject: ['connections'],
    apply(ctx) {
      mountAccountProvider(ctx, 'gitee', [createRepositoryReadConnector(giteeRepositoryProtocol)]);
    }
  };
}
