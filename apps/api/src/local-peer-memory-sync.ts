import { PeerTrustError } from '@keeco/identity';
import type { SyncDomainQuery, SyncScope } from '@keeco/session';
import type { ScopedMemoryActor } from '@keeco/execution-plane';
import type { CoreMemoryPort } from '@keeco/plugins/memory';

/** Storage projection only: scope visibility is resolved by the current neutral memory owner. */
export function localPeerMemorySync(options: {
  query: SyncDomainQuery;
  core(): CoreMemoryPort<ScopedMemoryActor> | undefined;
  actor(): Promise<{ tenantId: string; userId: string; ownerId?: string } | null>;
}) {
  const actor = async () => {
    const current = await options.actor();
    if (!current?.ownerId) throw new PeerTrustError('peer_local_auth_required', 401);
    return current;
  };
  return {
    query: async (sql: string, params: readonly (string | number | null)[]) => {
      if (!sql.includes('FROM memory_records')) return options.query(sql, params);
      const current = await actor();
      // The local owner's records carry no tenant of their own; the sync window compares epoch milliseconds.
      const projection = `WITH peer_memory_projection AS (SELECT id, ? AS tenant_id, scope_kind, scope_id,
        title, revision, enabled, deleted,
        CAST(ROUND(unixepoch(updated_at,'subsec')*1000) AS INTEGER) AS updated_at
        FROM memory_records) `;
      return options.query(
        projection + sql.replaceAll('FROM memory_records', 'FROM peer_memory_projection'),
        [current.tenantId, ...params]
      );
    },
    memory: {
      visibleScopes: async (scope: SyncScope) => {
        const current = await actor();
        if (
          scope.tenantId !== current.tenantId ||
          scope.principal.type !== 'user' ||
          scope.principal.id !== current.userId
        )
          return [];
        const core = options.core();
        if (!core) throw new PeerTrustError('peer_sync_memory_unavailable', 503);
        return core.scopes({ user: { id: current.userId, tenantId: current.tenantId } });
      }
    }
  };
}
