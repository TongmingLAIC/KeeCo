import {
  SqlProtocolRouteGraphReader,
  migrateSqliteModelCatalog,
  type SqliteCatalogDatabase
} from '@keeco/model-gateway';
import { sqliteEngine, type StorageEngine } from '@keeco/storage/driver';

/** Protocol metadata shares the model's authoritative database and tenant scope. */
export interface ModelGraphStore {
  get(tenantId: string, modelId: string): Promise<{ graph: unknown } | null>;
  set(tenantId: string, modelId: string, graph: unknown, actorUserId: string): Promise<boolean>;
}

/** Only a live managed model takes a graph, and every change is audited with its predecessor. */
export class SqlModelGraphStore extends SqlProtocolRouteGraphReader implements ModelGraphStore {
  constructor(private readonly store: StorageEngine) {
    super(store);
  }

  set(tenantId: string, modelId: string, graph: unknown, actorUserId: string): Promise<boolean> {
    const encoded = JSON.stringify(graph);
    return this.store.transact(async (tx) => {
      const held = await tx.query(
        `UPDATE models SET protocol_route_graph=protocol_route_graph
          WHERE id=? AND tenant_id=? AND owner_user_id IS NULL AND NOT deleted`,
        [modelId, tenantId]
      );
      if (!held.changes) return false;
      const previous = (
        await tx.query(
          'SELECT CAST(protocol_route_graph AS TEXT) AS graph FROM models WHERE id=? AND tenant_id=?',
          [modelId, tenantId]
        )
      ).rows[0]?.['graph'];
      await tx.query('UPDATE models SET protocol_route_graph=? WHERE id=? AND tenant_id=?', [
        encoded,
        modelId,
        tenantId
      ]);
      await tx.query(
        `INSERT INTO identity_audit_log (tenant_id, actor_user_id, action, resource_type, resource_id, payload, created_at)
         VALUES (?,?,'model.routing.update','model',?,?,?)`,
        [
          tenantId,
          actorUserId,
          modelId,
          JSON.stringify({
            before:
              previous === null || previous === undefined
                ? null
                : (JSON.parse(String(previous)) as unknown),
            after: graph
          }),
          await tx.now()
        ]
      );
      return true;
    });
  }
}

export async function openSqliteModelGraphStore(
  db: SqliteCatalogDatabase
): Promise<SqlModelGraphStore> {
  await migrateSqliteModelCatalog(db);
  return new SqlModelGraphStore(sqliteEngine(db));
}
