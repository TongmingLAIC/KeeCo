import type { StorageEngine } from '@keeco/storage';
import type { AgentMemoryContexts } from '@keeco/plugins/composition/libraries/memory-source';

/** Minimal read boundary for pre-Session memory references. The archive is
 * immutable; aliases and the memory owner still enforce current authorization. */
export class HistoricalRunContexts {
  constructor(private readonly engine: Pick<StorageEngine, 'query'>) {}
  get memoryContexts(): AgentMemoryContexts {
    return {
      getOuterRun: async (id) => {
        const row = (
          await this.engine.query(
            `SELECT r.tenant_id, r.record, a.session_id
             FROM retired_product_records r JOIN session_aliases a
             ON a.tenant_id=r.tenant_id AND a.source_kind='collaboration'
             AND a.source_id=r.collaboration_id
             WHERE r.source_table='collaboration_runs' AND r.record_id=?`,
            [id]
          )
        ).rows[0];
        if (!row) return null;
        const record = JSON.parse(String(row['record'])) as Record<string, unknown>;
        return {
          tenantId: String(row['tenant_id']),
          workspaceId: record['workspace_id'] as string,
          principal: (record['principal'] ?? null) as {
            subjectKind: string;
            subjectId: string;
          } | null,
          collaborationId: String(row['session_id'])
        };
      }
    };
  }
}
