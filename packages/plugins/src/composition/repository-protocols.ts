import { githubRepositoryProtocol } from '../modules/github/protocol.js';
import { giteeRepositoryProtocol } from '../modules/gitee/protocol.js';
import type { RepositoryHostingProtocol } from '@keeco/repository-hosting';
export const repositoryProtocols: readonly RepositoryHostingProtocol[] = [
  githubRepositoryProtocol,
  giteeRepositoryProtocol
];
export function repositoryProtocol(id: string) {
  const protocol = repositoryProtocols.find((entry) => entry.id === id);
  if (!protocol) throw new Error('Repository provider is not installed');
  return protocol;
}
