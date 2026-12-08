import type { StorageEngine } from '@keeco/storage/driver';
import type { ProtocolRouteGraphReader } from '../protocol-routing.js';

/** Borrows the selected business database; shared by API and execution workers. */
export class SqlProtocolRouteGraphReader implements ProtocolRouteGraphReader {
  constructor(protected readonly engine: Pick<StorageEngine, 'query'>) {}
  async get(tenantId: string, modelId: string): Promise<{ graph: unknown } | null> {
    const row = (
      await this.engine.query(
        'SELECT CAST(protocol_route_graph AS TEXT) AS graph FROM models WHERE id=? AND tenant_id=? AND NOT deleted',
        [modelId, tenantId]
      )
    ).rows[0];
    if (!row) return null;
    const graph = row['graph'];
    return {
      graph: graph === null || graph === undefined ? null : (JSON.parse(String(graph)) as unknown)
    };
  }
}
