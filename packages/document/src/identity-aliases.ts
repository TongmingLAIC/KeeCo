import { DocumentError, validDocumentDigest, validId } from './types.js';
import type { DocumentIdentityAlias } from './store.js';

/** Bounded, sorted locking set shared by all identity adapters. No entity allocation here. */
export function identityAliases(
  primary: DocumentIdentityAlias,
  aliases: readonly DocumentIdentityAlias[]
): DocumentIdentityAlias[] {
  if (aliases.length > 15)
    throw new DocumentError('document_invalid', 'document：身份别名过多。');
  const unique = new Map<string, DocumentIdentityAlias>();
  for (const entry of [primary, ...aliases]) {
    if (!validDocumentDigest(entry.aliasDigest) || !validId(entry.legacyDocumentId))
      throw new DocumentError('document_invalid', 'document：身份绑定无效。');
    const existing = unique.get(entry.aliasDigest);
    if (existing && existing.legacyDocumentId !== entry.legacyDocumentId)
      throw new DocumentError('document_invalid', 'document：身份别名不一致。');
    unique.set(entry.aliasDigest, { ...entry });
  }
  return [...unique.values()].sort((left, right) =>
    left.aliasDigest < right.aliasDigest ? -1 : left.aliasDigest > right.aliasDigest ? 1 : 0
  );
}

export function existingIdentity(ids: Iterable<string>): string | undefined {
  const unique = new Set(ids);
  if (unique.size > 1)
    throw new DocumentError(
      'document_identity_conflict',
      '同一附件已有多份独立编辑文档，所有内容均已保留。请从原文档入口核对后再合并。'
    );
  return unique.values().next().value;
}
