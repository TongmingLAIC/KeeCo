import type { CatalogSqlDatabase, CatalogSqlStatement } from './sqlite.js';
import type { ModelCatalogStore } from './port.js';
import type {
  ModelCatalogSourceStore,
  ModelDescriptorRevision,
  ModelDescriptorSelection,
  ModelSourceAuthor,
  ModelSourceChange,
  ModelSourceEvidence,
  ModelSourceKind,
  ModelSourceRow
} from './source-types.js';
import {
  modelSourceSemantic,
  planModelSourceEvidence,
  sourceCanonical,
  sourceDrift,
  validateModelSourceEvidence
} from './source-evidence.js';

export const modelSourceSchema: CatalogSqlStatement[] = [
  {
    sql: `CREATE TABLE model_source_evidence(id TEXT PRIMARY KEY,tenant_id TEXT NOT NULL,kind TEXT NOT NULL,resource_id TEXT NOT NULL,model_id TEXT,predecessor_id TEXT,body TEXT NOT NULL CHECK(json_valid(body)))`
  },
  {
    sql: `CREATE TABLE model_source_heads(tenant_id TEXT NOT NULL,kind TEXT NOT NULL,resource_id TEXT NOT NULL,evidence_id TEXT NOT NULL REFERENCES model_source_evidence(id),PRIMARY KEY(tenant_id,kind,resource_id))`
  },
  {
    sql: `CREATE INDEX model_source_route_inventory ON model_source_evidence(tenant_id,model_id,resource_id)`
  },
  {
    sql: `CREATE TABLE model_descriptor_revisions(id TEXT PRIMARY KEY,tenant_id TEXT NOT NULL,model_id TEXT NOT NULL,digest TEXT NOT NULL,body TEXT NOT NULL CHECK(json_valid(body)))`
  },
  ...['model_source_evidence', 'model_descriptor_revisions'].flatMap((table) =>
    ['UPDATE', 'DELETE'].map((op) => ({
      sql: `CREATE TRIGGER ${table}_${op.toLowerCase()}_immutable BEFORE ${op} ON ${table} BEGIN SELECT RAISE(ABORT,'model_source_immutable'); END`
    }))
  )
];
export function catalogSourceEntryStatement(
  kind: ModelSourceKind,
  row: ModelSourceRow
): CatalogSqlStatement {
  const r = row as unknown as Record<string, unknown>;
  return {
    sql: `INSERT INTO model_catalog_entries(id,tenant_id,entity,owner_user_id,provider_id,model_id,model_catalog_id,provider_key,status,route_kind,priority,created_at,updated_at,deleted,record) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,0,?) ON CONFLICT(id) DO UPDATE SET owner_user_id=excluded.owner_user_id,provider_id=excluded.provider_id,model_id=excluded.model_id,model_catalog_id=excluded.model_catalog_id,provider_key=excluded.provider_key,status=excluded.status,route_kind=excluded.route_kind,priority=excluded.priority,updated_at=excluded.updated_at,record=excluded.record`,
    params: [
      row.id,
      row.tenantId,
      kind,
      (r['ownerUserId'] as string) ?? null,
      (r['providerId'] as string) ?? null,
      (r['modelId'] as string) ?? null,
      (r['modelCatalogId'] as string) ?? null,
      (r['providerKey'] as string) ?? null,
      (r['status'] as string) ?? null,
      (r['routeKind'] as string) ?? null,
      (r['priority'] as number) ?? null,
      row.createdAt.getTime(),
      row.updatedAt.getTime(),
      JSON.stringify(row)
    ]
  };
}
export class SqliteModelCatalogSources implements ModelCatalogSourceStore {
  constructor(
    private readonly db: CatalogSqlDatabase,
    private readonly catalog: ModelCatalogStore
  ) {}
  async initialize() {
    await this.db.migrate('model-catalog-source', 1, modelSourceSchema);
  }
  async getSourceEvidence(tenantId: string, kind: ModelSourceKind, id: string) {
    const row = (
      await this.db.query(
        'SELECT e.body FROM model_source_heads h JOIN model_source_evidence e ON e.id=h.evidence_id WHERE h.tenant_id=? AND h.kind=? AND h.resource_id=?',
        [tenantId, kind, id]
      )
    ).rows[0];
    if (!row) return null;
    const evidence = JSON.parse(String(row['body'])) as ModelSourceEvidence;
    validateModelSourceEvidence(evidence);
    return evidence;
  }
  async listRouteSourceEvidence(tenantId: string, modelId: string) {
    const rows = (
      await this.db.query(
        "SELECT e.body FROM model_source_heads h JOIN model_source_evidence e ON e.id=h.evidence_id WHERE h.tenant_id=? AND h.kind='route' AND e.model_id=? ORDER BY h.resource_id",
        [tenantId, modelId]
      )
    ).rows;
    return rows.map((row) => {
      const e = JSON.parse(String(row['body'])) as ModelSourceEvidence;
      validateModelSourceEvidence(e);
      return e;
    });
  }
  private async guards(
    kind: ModelSourceKind,
    row: ModelSourceRow | null,
    id: string,
    tenantId: string
  ): Promise<{ statements: CatalogSqlStatement[]; current: ModelSourceRow | null }> {
    const raw = (
      await this.db.query(
        'SELECT record,deleted FROM model_catalog_entries WHERE tenant_id=? AND entity=? AND id=?',
        [tenantId, kind, id]
      )
    ).rows[0];
    const current =
      raw && !raw['deleted'] ? (JSON.parse(String(raw['record'])) as ModelSourceRow) : null;
    if (
      Boolean(current) !== Boolean(row) ||
      (current &&
        row &&
        sourceCanonical(modelSourceSemantic(kind, current)) !==
          sourceCanonical(modelSourceSemantic(kind, row)))
    )
      sourceDrift();
    return {
      current,
      statements: raw
        ? [
            {
              sql: 'SELECT 1 FROM model_catalog_entries WHERE tenant_id=? AND entity=? AND id=? AND record=? AND deleted=?',
              params: [tenantId, kind, id, String(raw['record']), Number(raw['deleted'])],
              expectRows: 1
            }
          ]
        : [
            {
              sql: 'SELECT 1 WHERE NOT EXISTS(SELECT 1 FROM model_catalog_entries WHERE id=?)',
              params: [id],
              expectRows: 1
            }
          ]
    };
  }
  private headGuard(
    tenantId: string,
    kind: ModelSourceKind,
    id: string,
    previous: ModelSourceEvidence | null
  ): CatalogSqlStatement {
    return previous
      ? {
          sql: 'SELECT 1 FROM model_source_heads WHERE tenant_id=? AND kind=? AND resource_id=? AND evidence_id=?',
          params: [tenantId, kind, id, previous.id],
          expectRows: 1
        }
      : {
          sql: 'SELECT 1 WHERE NOT EXISTS(SELECT 1 FROM model_source_heads WHERE tenant_id=? AND kind=? AND resource_id=?)',
          params: [tenantId, kind, id],
          expectRows: 1
        };
  }
  async commitAuthoredDescriptorChange(
    author: ModelSourceAuthor,
    changes: readonly ModelSourceChange[]
  ) {
    await this.db.coordinate(`model-source:${author.scope.tenantId}`, async () => {
      const statements: CatalogSqlStatement[] = [];
      for (const change of changes) {
        const row = change.after ?? change.before;
        if (!row) sourceDrift();
        const before = await this.guards(change.kind, change.before, row.id, row.tenantId);
        if (change.kind === 'provider' && change.before && change.after && before.current) {
          const old = change.before as import('./types.js').ProviderRecord;
          const next = change.after as import('./types.js').ProviderRecord;
          if (
            (next.baseUrl !== old.baseUrl || next.credentialRef !== old.credentialRef) &&
            (before.current as import('./types.js').ProviderRecord).credentialRef !==
              old.credentialRef
          )
            sourceDrift();
        }
        const previous = await this.getSourceEvidence(row.tenantId, change.kind, row.id);
        const evidence = planModelSourceEvidence(author, change, previous);
        statements.push(
          ...before.statements,
          this.headGuard(row.tenantId, change.kind, row.id, previous)
        );
        if (change.after) {
          let next = change.after;
          if (change.kind === 'provider' && change.before && before.current) {
            const old = change.before as import('./types.js').ProviderRecord,
              proposed = change.after as import('./types.js').ProviderRecord;
            const current = before.current as import('./types.js').ProviderRecord;
            const { alias: proposedAlias, ...fields } = proposed;
            const alias = old.alias === proposedAlias ? current.alias : proposedAlias;
            next = {
              ...fields,
              ...(alias ? { alias } : {}),
              credentialRef:
                old.credentialRef === proposed.credentialRef
                  ? current.credentialRef
                  : proposed.credentialRef
            };
          }
          statements.push(catalogSourceEntryStatement(change.kind, next));
        } else
          statements.push({
            sql: `UPDATE model_catalog_entries SET deleted=1,updated_at=?${change.kind === 'provider' ? ",record=json_set(record, '$.credentialRef', '')" : ''} WHERE tenant_id=? AND id=? AND entity=? AND deleted=0`,
            params: [Date.now(), row.tenantId, row.id, change.kind],
            expectRows: 1
          });
        if (evidence) {
          statements.push(
            {
              sql: 'INSERT INTO model_source_evidence(id,tenant_id,kind,resource_id,model_id,predecessor_id,body) VALUES(?,?,?,?,?,?,?)',
              params: [
                evidence.id,
                evidence.tenantId,
                evidence.kind,
                evidence.resourceId,
                evidence.modelCatalogId,
                evidence.predecessorId,
                JSON.stringify(evidence)
              ]
            },
            {
              sql: 'INSERT INTO model_source_heads(tenant_id,kind,resource_id,evidence_id) VALUES(?,?,?,?) ON CONFLICT(tenant_id,kind,resource_id) DO UPDATE SET evidence_id=excluded.evidence_id',
              params: [evidence.tenantId, evidence.kind, evidence.resourceId, evidence.id]
            }
          );
        }
      }
      await this.db.transaction(statements);
    });
  }
  async saveDescriptor(revision: ModelDescriptorRevision, selection: ModelDescriptorSelection) {
    const statements: CatalogSqlStatement[] = [];
    for (const [kind, rows] of [
      ['model', [selection.model]],
      ['route', selection.routes],
      ['provider', selection.providers]
    ] as const) {
      for (const row of rows)
        statements.push(...(await this.guards(kind, row, row.id, row.tenantId)).statements);
    }
    statements.push({
      sql: "SELECT 1 WHERE (SELECT COUNT(*) FROM model_catalog_entries WHERE tenant_id=? AND entity='route' AND model_catalog_id=? AND deleted=0)=?",
      params: [revision.tenantId, revision.modelId, selection.routes.length],
      expectRows: 1
    });
    for (const e of selection.evidence)
      statements.push(this.headGuard(e.tenantId, e.kind, e.resourceId, e));
    statements.push(
      {
        sql: "SELECT 1 WHERE (SELECT COUNT(*) FROM model_source_heads h JOIN model_source_evidence e ON e.id=h.evidence_id WHERE h.tenant_id=? AND h.kind='route' AND e.model_id=?)=?",
        params: [
          revision.tenantId,
          revision.modelId,
          selection.evidence.filter((e) => e.kind === 'route').length
        ],
        expectRows: 1
      },
      {
        sql: 'INSERT INTO model_descriptor_revisions(id,tenant_id,model_id,digest,body) VALUES(?,?,?,?,?)',
        params: [
          revision.id,
          revision.tenantId,
          revision.modelId,
          revision.digest,
          JSON.stringify(revision)
        ]
      }
    );
    await this.db.transaction(statements);
  }
  async getDescriptor(tenantId: string, id: string) {
    const row = (
      await this.db.query(
        'SELECT body FROM model_descriptor_revisions WHERE tenant_id=? AND id=?',
        [tenantId, id]
      )
    ).rows[0];
    return row ? (JSON.parse(String(row['body'])) as ModelDescriptorRevision) : null;
  }
}
