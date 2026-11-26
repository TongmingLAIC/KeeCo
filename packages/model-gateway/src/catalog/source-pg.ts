import type { Pool } from 'pg';
import type { ModelCatalogStore } from './port.js';
import type {
  ModelCatalogSourceStore,
  ModelDescriptorRevision,
  ModelDescriptorSelection,
  ModelSourceAuthor,
  ModelSourceChange,
  ModelSourceEvidence,
  ModelSourceKind
} from './source-types.js';
import {
  modelSourceSemantic,
  planModelSourceEvidence,
  sourceCanonical,
  sourceDrift,
  validateModelSourceEvidence
} from './source-evidence.js';
import type { ModelRecord, ProviderRecord, RouteRecord } from './types.js';

type Queryable = Pick<Pool, 'query'>;
export class PgModelCatalogSources implements ModelCatalogSourceStore {
  constructor(
    private readonly pool: Pool,
    private readonly makeCatalog: (db: Queryable) => ModelCatalogStore
  ) {}
  async getSourceEvidence(
    tenantId: string,
    kind: ModelSourceKind,
    id: string,
    db: Queryable = this.pool
  ) {
    const row = (
      await db.query(
        'SELECT e.body FROM model_source_heads h JOIN model_source_evidence e ON e.id=h.evidence_id WHERE h.tenant_id=$1 AND h.kind=$2 AND h.resource_id=$3',
        [tenantId, kind, id]
      )
    ).rows[0];
    if (!row) return null;
    const e = row.body as ModelSourceEvidence;
    validateModelSourceEvidence(e);
    return e;
  }
  async listRouteSourceEvidence(tenantId: string, modelId: string, db: Queryable = this.pool) {
    const rows = (
      await db.query(
        "SELECT e.body FROM model_source_heads h JOIN model_source_evidence e ON e.id=h.evidence_id WHERE h.tenant_id=$1 AND h.kind='route' AND e.model_id=$2 ORDER BY h.resource_id",
        [tenantId, modelId]
      )
    ).rows;
    return rows.map((row) => {
      const e = row.body as ModelSourceEvidence;
      validateModelSourceEvidence(e);
      return e;
    });
  }
  async commitAuthoredDescriptorChange(
    author: ModelSourceAuthor,
    changes: readonly ModelSourceChange[]
  ) {
    const db = await this.pool.connect();
    try {
      await db.query('BEGIN');
      await db.query(
        'LOCK TABLE model_providers,models,model_routes,model_source_heads IN ROW EXCLUSIVE MODE'
      );
      const catalog = this.makeCatalog(db);
      for (const change of changes) {
        const row = change.after ?? change.before;
        if (!row) sourceDrift();
        const table = { provider: 'model_providers', model: 'models', route: 'model_routes' }[
          change.kind
        ];
        await db.query(`SELECT id FROM ${table} WHERE tenant_id=$1 AND id=$2 FOR UPDATE`, [
          row.tenantId,
          row.id
        ]);
        const current = await (change.kind === 'provider'
          ? catalog.getProvider(row.tenantId, row.id)
          : change.kind === 'model'
            ? catalog.getModel(row.tenantId, row.id)
            : catalog.getRoute(row.tenantId, row.id));
        if (
          Boolean(current) !== Boolean(change.before) ||
          (current &&
            change.before &&
            sourceCanonical(modelSourceSemantic(change.kind, current)) !==
              sourceCanonical(modelSourceSemantic(change.kind, change.before)))
        )
          sourceDrift();
        if (change.kind === 'provider' && change.before && change.after && current) {
          const old = change.before as import('./types.js').ProviderRecord;
          const next = change.after as import('./types.js').ProviderRecord;
          if (
            (next.baseUrl !== old.baseUrl || next.credentialRef !== old.credentialRef) &&
            (current as import('./types.js').ProviderRecord).credentialRef !== old.credentialRef
          )
            sourceDrift();
        }
        const previous = await this.getSourceEvidence(row.tenantId, change.kind, row.id, db);
        // Validate continuity before writes; evidence of the actual normalized row is appended below.
        planModelSourceEvidence(author, change, previous);
        if (!change.after) {
          if (change.kind === 'provider') await catalog.deleteProvider(row.tenantId, row.id);
          else if (change.kind === 'model') await catalog.deleteModel(row.tenantId, row.id);
          else await catalog.deleteRoute(row.tenantId, row.id);
        } else if (change.kind === 'provider') {
          const after = change.after as ProviderRecord;
          if (!change.before) {
            if ((await catalog.createProvider(after)).outcome !== 'created') sourceDrift();
          } else {
            const before = change.before as ProviderRecord;
            const { credentialRef, alias, ...patch } = after;
            await catalog.updateProvider(row.tenantId, row.id, {
              ...patch,
              ...(alias !== before.alias ? { alias: alias ?? null } : {}),
              ...(credentialRef !== before.credentialRef ? { credentialRef } : {})
            });
          }
        } else if (change.kind === 'model') {
          if (!change.before) {
            if ((await catalog.createModel(change.after as ModelRecord)).outcome !== 'created')
              sourceDrift();
          } else await catalog.updateModel(row.tenantId, row.id, change.after as ModelRecord);
        } else {
          const r = change.after as RouteRecord;
          if (change.before) await catalog.updateRoute(row.tenantId, row.id, r);
          else
            await db.query(
              `INSERT INTO model_routes(id,tenant_id,model_catalog_id,provider_id,upstream_model_id,priority,weight,compliance_tags,protocol_capabilities,protocol,status,route_kind,created_at,updated_at) VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9::jsonb,$10,$11,$12,now(),now())`,
              [
                r.id,
                r.tenantId,
                r.modelCatalogId,
                r.providerId,
                r.upstreamModelId,
                r.priority,
                r.weight,
                [...r.complianceTags],
                JSON.stringify(r.protocolCapabilities),
                r.protocol,
                r.status,
                r.routeKind
              ]
            );
        }
        const persisted = change.after
          ? await (change.kind === 'provider'
              ? catalog.getProvider(row.tenantId, row.id)
              : change.kind === 'model'
                ? catalog.getModel(row.tenantId, row.id)
                : catalog.getRoute(row.tenantId, row.id))
          : null;
        if (change.after && !persisted) sourceDrift();
        const evidence = planModelSourceEvidence(author, { ...change, after: persisted }, previous);
        if (evidence) {
          await db.query(
            'INSERT INTO model_source_evidence(id,tenant_id,kind,resource_id,model_id,predecessor_id,body) VALUES($1,$2,$3,$4,$5,$6,$7::jsonb)',
            [
              evidence.id,
              evidence.tenantId,
              evidence.kind,
              evidence.resourceId,
              evidence.modelCatalogId,
              evidence.predecessorId,
              JSON.stringify(evidence)
            ]
          );
          const result = previous
            ? await db.query(
                'UPDATE model_source_heads SET evidence_id=$4 WHERE tenant_id=$1 AND kind=$2 AND resource_id=$3 AND evidence_id=$5',
                [row.tenantId, change.kind, row.id, evidence.id, previous.id]
              )
            : await db.query(
                'INSERT INTO model_source_heads(tenant_id,kind,resource_id,evidence_id) VALUES($1,$2,$3,$4) ON CONFLICT DO NOTHING',
                [row.tenantId, change.kind, row.id, evidence.id]
              );
          if (result.rowCount !== 1) sourceDrift();
        }
      }
      await db.query('COMMIT');
    } catch (error) {
      await db.query('ROLLBACK');
      throw error;
    } finally {
      db.release();
    }
  }
  async saveDescriptor(revision: ModelDescriptorRevision, selection: ModelDescriptorSelection) {
    const db = await this.pool.connect();
    try {
      await db.query('BEGIN');
      // Full selection is checked while all affected catalog writers are excluded.
      await db.query(
        'LOCK TABLE model_providers,models,model_routes,model_source_heads IN SHARE MODE'
      );
      const c = this.makeCatalog(db);
      const model = await c.getModel(revision.tenantId, revision.modelId);
      if (
        !model ||
        sourceCanonical(modelSourceSemantic('model', model)) !==
          sourceCanonical(modelSourceSemantic('model', selection.model))
      )
        sourceDrift();
      const routes = await c.listRoutes(revision.tenantId, revision.modelId);
      const normalized = (rows: RouteRecord[]) =>
        rows
          .map((r) => modelSourceSemantic('route', r))
          .sort((a, b) => String(a['id']).localeCompare(String(b['id'])));
      if (sourceCanonical(normalized(routes)) !== sourceCanonical(normalized(selection.routes)))
        sourceDrift();
      for (const provider of selection.providers) {
        const p = await c.getProvider(revision.tenantId, provider.id);
        if (
          !p ||
          sourceCanonical(modelSourceSemantic('provider', p)) !==
            sourceCanonical(modelSourceSemantic('provider', provider))
        )
          sourceDrift();
      }
      for (const evidence of selection.evidence) {
        if (
          (await this.getSourceEvidence(evidence.tenantId, evidence.kind, evidence.resourceId, db))
            ?.id !== evidence.id
        )
          sourceDrift();
      }
      if (
        (await this.listRouteSourceEvidence(revision.tenantId, revision.modelId, db)).length !==
        selection.evidence.filter((e) => e.kind === 'route').length
      )
        sourceDrift();
      await db.query(
        'INSERT INTO model_descriptor_revisions(id,tenant_id,model_id,digest,body) VALUES($1,$2,$3,$4,$5::jsonb)',
        [
          revision.id,
          revision.tenantId,
          revision.modelId,
          revision.digest,
          JSON.stringify(revision)
        ]
      );
      await db.query('COMMIT');
    } catch (error) {
      await db.query('ROLLBACK');
      throw error;
    } finally {
      db.release();
    }
  }
  async getDescriptor(tenantId: string, id: string) {
    return (
      ((
        await this.pool.query(
          'SELECT body FROM model_descriptor_revisions WHERE tenant_id=$1 AND id=$2',
          [tenantId, id]
        )
      ).rows[0]?.body as ModelDescriptorRevision | undefined) ?? null
    );
  }
}
