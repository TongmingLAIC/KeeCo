import protocols from './bindings/repository.protocol.js';
import type { RepositoryHostingProtocol } from '@keeco/repository-hosting';
export const repositoryProtocols: readonly RepositoryHostingProtocol[] = protocols;
if (new Set(repositoryProtocols.map((entry) => entry.id)).size !== repositoryProtocols.length)
  throw new Error('Duplicate repository protocol');
export function repositoryProtocol(id: string) {
  const protocol = repositoryProtocols.find((entry) => entry.id === id);
  if (!protocol) throw new Error('Repository provider is not installed');
  return protocol;
}
