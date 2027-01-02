import type { ImportCounts } from './legacy-import-plan.js';
import {
  type LegacyImportPlan,
  type LegacySnapshot,
  type LegacyTableName,
  type TargetInventory,
  type TargetMatchProof,
  type TransformedGrant,
  type TransformedModel,
  type TransformedProvider,
  type TransformedRoute,
  assertTargetAcceptsPlan,
  assertTargetMatchesPlan
} from './legacy-import-plan.js';

export type LegacyImportBatchStatus = 'in_progress' | 'completed' | 'failed' | 'rolled_back';

export interface LegacyImportBatchRecord {
  readonly id: string;
  readonly sourceSchema: string;
  readonly targetSchema: string;
  readonly transformVersion: string;
  readonly snapshotDigest: string;
  readonly planDigest: string;
  readonly status: LegacyImportBatchStatus;
  readonly sourceCounts: unknown;
  readonly selectedCounts: unknown;
  readonly writtenCounts: unknown;
  readonly verifiedCounts: unknown;
  readonly ownerMarker: string;
}

export interface LegacyImportCheckpoint {
  readonly tableName: LegacyTableName;
  readonly lastId: string | null;
  readonly written: number;
  status: 'pending' | 'written' | 'verified';
}

export interface VerifiedTargetRows {
  readonly providers: readonly TransformedProvider[];
  readonly models: readonly TransformedModel[];
  readonly routes: readonly TransformedRoute[];
  readonly grants: readonly TransformedGrant[];
}

export interface LegacyImportApplyResult {
  readonly batch: LegacyImportBatchRecord;
  readonly checkpoints: readonly LegacyImportCheckpoint[];
  readonly verified: VerifiedTargetRows;
  readonly written: ImportCounts;
  readonly targetFieldDigests: TargetMatchProof['fieldDigests'];
  readonly targetRowDigests: TargetMatchProof['rowDigests'];
}

export interface LegacyImportStore {
  captureSnapshot(sourceSchema: string): Promise<LegacySnapshot>;
  readTargetInventory(targetSchema: string): Promise<TargetInventory>;
  findCompletedBatch(
    targetSchema: string,
    planDigest: string
  ): Promise<LegacyImportBatchRecord | null>;
  applyPlan(
    plan: LegacyImportPlan,
    options: { ownerMarker: string; simulateFailureAfter?: LegacyTableName }
  ): Promise<LegacyImportApplyResult>;
}

export function emptyInventory(): TargetInventory {
  return {
    providers: new Map(),
    models: new Map(),
    routes: new Map(),
    grants: new Map()
  };
}

const ZERO_COUNTS: ImportCounts = { providers: 0, models: 0, routes: 0, grants: 0 };

function applyResult(
  batch: LegacyImportBatchRecord,
  checkpoints: readonly LegacyImportCheckpoint[],
  proof: TargetMatchProof,
  written: ImportCounts
): LegacyImportApplyResult {
  return {
    batch,
    checkpoints,
    verified: {
      providers: proof.providers,
      models: proof.models,
      routes: proof.routes,
      grants: proof.grants
    },
    written,
    targetFieldDigests: proof.fieldDigests,
    targetRowDigests: proof.rowDigests
  };
}

interface SchemaData {
  providers: Map<string, Record<string, unknown>>;
  models: Map<string, Record<string, unknown>>;
  routes: Map<string, Record<string, unknown>>;
  grants: Map<string, Record<string, unknown>>;
  batches: Map<string, LegacyImportBatchRecord>;
}

function cloneMap(map: Map<string, Record<string, unknown>>): Map<string, Record<string, unknown>> {
  return new Map([...map.entries()].map(([id, row]) => [id, { ...row }]));
}

function asRecord(row: object): Record<string, unknown> {
  return { ...row } as Record<string, unknown>;
}

function tableMap(
  table: LegacyTableName,
  inventory: TargetInventory
): ReadonlyMap<string, Record<string, unknown>> {
  if (table === 'providers') return inventory.providers;
  if (table === 'models') return inventory.models;
  if (table === 'routes') return inventory.routes;
  return inventory.grants;
}

/**
 * In-memory catalog copy used for dry-run / apply / rollback loopback tests.
 * Transactions clone the target schema and restore it on failure so a thrown
 * interrupt never leaves a half-batch visible.
 */
export class InMemoryLegacyImportStore implements LegacyImportStore {
  private readonly schemas = new Map<string, SchemaData>();
  /** Test-only: committed target mutation before apply re-reads inventory. */
  beforeApply?: () => void | Promise<void>;

  seedSource(schema: string, tables: Partial<Omit<SchemaData, 'batches'>>): void {
    const data = this.ensure(schema);
    if (tables.providers) data.providers = cloneMap(tables.providers);
    if (tables.models) data.models = cloneMap(tables.models);
    if (tables.routes) data.routes = cloneMap(tables.routes);
    if (tables.grants) data.grants = cloneMap(tables.grants);
  }

  seedTarget(schema: string, tables: Partial<Omit<SchemaData, 'batches'>>): void {
    this.seedSource(schema, tables);
  }

  private ensure(schema: string): SchemaData {
    let data = this.schemas.get(schema);
    if (!data) {
      data = {
        providers: new Map(),
        models: new Map(),
        routes: new Map(),
        grants: new Map(),
        batches: new Map()
      };
      this.schemas.set(schema, data);
    }
    return data;
  }

  async captureSnapshot(sourceSchema: string): Promise<LegacySnapshot> {
    const data = this.ensure(sourceSchema);
    const sort = (map: Map<string, Record<string, unknown>>): Record<string, unknown>[] =>
      [...map.values()].sort((a, b) => String(a['id'] ?? '').localeCompare(String(b['id'] ?? '')));
    return {
      sourceSchema,
      capturedAt: new Date().toISOString(),
      providers: sort(data.providers),
      models: sort(data.models),
      routes: sort(data.routes),
      grants: sort(data.grants)
    };
  }

  async readTargetInventory(targetSchema: string): Promise<TargetInventory> {
    const data = this.ensure(targetSchema);
    return {
      providers: cloneMap(data.providers),
      models: cloneMap(data.models),
      routes: cloneMap(data.routes),
      grants: cloneMap(data.grants)
    };
  }

  async findCompletedBatch(
    targetSchema: string,
    planDigest: string
  ): Promise<LegacyImportBatchRecord | null> {
    const data = this.ensure(targetSchema);
    for (const batch of data.batches.values()) {
      if (batch.planDigest === planDigest && batch.status === 'completed') return batch;
    }
    return null;
  }

  async applyPlan(
    plan: LegacyImportPlan,
    options: { ownerMarker: string; simulateFailureAfter?: LegacyTableName }
  ): Promise<LegacyImportApplyResult> {
    if (this.beforeApply) await this.beforeApply();
    const target = this.ensure(plan.targetSchema);
    const backup = {
      providers: cloneMap(target.providers),
      models: cloneMap(target.models),
      routes: cloneMap(target.routes),
      grants: cloneMap(target.grants),
      batches: new Map(target.batches)
    };
    const batchId = `batch-${plan.planDigest.slice(0, 16)}`;
    const checkpoints: LegacyImportCheckpoint[] = [];
    try {
      const inventory: TargetInventory = {
        providers: cloneMap(target.providers),
        models: cloneMap(target.models),
        routes: cloneMap(target.routes),
        grants: cloneMap(target.grants)
      };
      for (const batch of target.batches.values()) {
        if (batch.planDigest === plan.planDigest && batch.status === 'completed') {
          const proof = assertTargetMatchesPlan(plan, inventory);
          return applyResult(batch, [], proof, ZERO_COUNTS);
        }
      }
      assertTargetAcceptsPlan(plan, inventory);
      const write = (table: LegacyTableName, rows: readonly { id: string }[]): void => {
        const map =
          table === 'providers'
            ? target.providers
            : table === 'models'
              ? target.models
              : table === 'routes'
                ? target.routes
                : target.grants;
        for (const row of rows) {
          if (tableMap(table, inventory).has(row.id)) continue;
          map.set(row.id, { ...asRecord(row), deleted: false });
        }
        checkpoints.push({
          tableName: table,
          lastId: rows.length ? rows[rows.length - 1]!.id : null,
          written: rows.length,
          status: 'written'
        });
        if (options.simulateFailureAfter === table) {
          throw new Error(`模拟中断，发生在 ${table} 之后`);
        }
      };
      write('providers', plan.selected.providers);
      write('models', plan.selected.models);
      write('routes', plan.selected.routes);
      write('grants', plan.selected.grants);
      const proof = assertTargetMatchesPlan(plan, {
        providers: cloneMap(target.providers),
        models: cloneMap(target.models),
        routes: cloneMap(target.routes),
        grants: cloneMap(target.grants)
      });
      for (const checkpoint of checkpoints) checkpoint.status = 'verified';
      const batch: LegacyImportBatchRecord = {
        id: batchId,
        sourceSchema: plan.sourceSchema,
        targetSchema: plan.targetSchema,
        transformVersion: plan.transformVersion,
        snapshotDigest: plan.snapshotDigest,
        planDigest: plan.planDigest,
        status: 'completed',
        sourceCounts: plan.sourceCounts,
        selectedCounts: plan.selectedCounts,
        writtenCounts: plan.selectedCounts,
        verifiedCounts: {
          providers: proof.providers.length,
          models: proof.models.length,
          routes: proof.routes.length,
          grants: proof.grants.length
        },
        ownerMarker: options.ownerMarker
      };
      target.batches.set(batchId, batch);
      return applyResult(batch, checkpoints, proof, plan.selectedCounts);
    } catch (error) {
      target.providers = backup.providers;
      target.models = backup.models;
      target.routes = backup.routes;
      target.grants = backup.grants;
      target.batches = backup.batches;
      throw error;
    }
  }

  targetCounts(schema: string): {
    providers: number;
    models: number;
    routes: number;
    grants: number;
  } {
    const data = this.ensure(schema);
    return {
      providers: data.providers.size,
      models: data.models.size,
      routes: data.routes.size,
      grants: data.grants.size
    };
  }

  credentialRef(schema: string, id: string): string | undefined {
    const value = this.ensure(schema).providers.get(id)?.['credential_ref'];
    return typeof value === 'string' ? value : undefined;
  }
}
