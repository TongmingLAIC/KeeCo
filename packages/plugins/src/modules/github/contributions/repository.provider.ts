import type { RepositoryProvider } from '../../../composition/slots/repository.provider.js';
import { githubRepositoryProtocol } from '../protocol.js';
import { createGithubProviderPlugin } from '../provider.js';

export default {
  order: 0,
  value: {
    id: githubRepositoryProtocol.id,
    name: '@keeco/plugins/github',
    create: createGithubProviderPlugin
  } satisfies RepositoryProvider
};
