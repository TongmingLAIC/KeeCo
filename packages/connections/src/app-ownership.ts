import type { Principal } from '@keeco/contracts';
import type { ProviderAppOwner, ProviderAppRecord } from './connection-core-store.js';
import type { ProviderDefinition } from './registry.js';

/** A previous installation's stored callback is not authority for the current host. */
export function trustedProductApp(
  provider: ProviderDefinition,
  record: ProviderAppRecord
): ProviderAppRecord | null {
  const app = provider.productApp;
  if (
    !app ||
    record.appType !== 'product' ||
    record.providerId !== provider.id ||
    record.status !== 'active' ||
    record.tenantId !== null ||
    record.clientId !== app.clientId ||
    record.clientType !== app.clientType
  )
    return null;
  return { ...record, redirectUris: app.redirectUris ?? [] };
}

/**
 * 个人提供方应用的所有者锚点（2026-10-30 个人提供方应用所有者模型）。
 *
 * 归属只来自服务端 Principal（accountId / ownerId），HTTP 永远不接受
 * owner 字段；存储层的 `owner` 列是唯一归属权威，租户只是首次登记时的
 * 凭据分区。这里只做纯折算与比较，不做任何 I/O。
 */

/** 发起主体 → 应用所有者；account/local-owner 之外的主体不能拥有个人应用。 */
export function providerAppOwnerOf(principal: Principal): ProviderAppOwner | null {
  switch (principal.kind) {
    case 'account':
      return { kind: 'account', id: principal.accountId };
    case 'local-owner':
      return { kind: 'local-owner', id: principal.ownerId };
    default:
      return null;
  }
}

/** 所有者相等：种类与 id 都一致才同意（跨种类一律不等价）。 */
export function sameProviderAppOwner(
  a: ProviderAppOwner | null,
  b: ProviderAppOwner | null
): boolean {
  if (!a || !b) return false;
  return a.kind === b.kind && a.id === b.id;
}
