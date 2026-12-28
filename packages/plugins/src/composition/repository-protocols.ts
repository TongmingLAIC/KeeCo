import protocols from './bindings/repository.protocol.js';
import type { RepositoryHostingProtocol } from '@keeco/repository-hosting';
export const repositoryProtocols: readonly RepositoryHostingProtocol[] = protocols;
if (new Set(repositoryProtocols.map((entry) => entry.id)).size !== repositoryProtocols.length)
  throw new Error('仓库协议重复。');
export function repositoryProtocol(id: string) {
  const protocol = repositoryProtocols.find((entry) => entry.id === id);
  if (!protocol) throw new Error('未安装仓库提供方。');
  return protocol;
}
