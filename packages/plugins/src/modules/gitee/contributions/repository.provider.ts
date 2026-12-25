import type { RepositoryProvider } from '../../../composition/slots/repository.provider.js';
import { giteeRepositoryProtocol } from '../protocol.js';
import { createGiteeProviderPlugin } from '../provider.js';

export default {
  order: 1,
  value: {
    id: giteeRepositoryProtocol.id,
    name: '@keeco/plugins/gitee',
    create: createGiteeProviderPlugin
  } satisfies RepositoryProvider
};
