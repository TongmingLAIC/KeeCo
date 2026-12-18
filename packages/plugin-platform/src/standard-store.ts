import {
  defineTable,
  type EngineStatement,
  type EngineValue,
  type GuardStatement,
  type StorageEngine,
  type StorageTransaction
} from '@keeco/storage/driver';
import {
  pluginComponentBindingSchema,
  pluginOwnerKey,
  pluginOwnerSchema,
  type PluginOwner
} from '@keeco/contracts';
import type { InstallationPatch, PluginPlatformStore } from './port.js';
import {
  PluginPlatformError,
  type PluginInstallationRecord,
  type PluginPackageRecord
} from './types.js';
import {
  emptyStandardState,
  StandardPluginError,
  type PluginComponentBinding,
  type StandardAssetRecord,
  type StandardMutation,
  type StandardPluginStore,
  type StandardResourceSelection,
  type StandardResourceView,
  type StandardState
} from './standard-types.js';

export const pluginStandardTenantsTable = defineTable({
  name: 'plugin_standard_tenants',
  columns: {
    tenant_id: { type: 'text', primaryKey: true },
    owner_key: { type: 'text', nullable: true },
    revision: { type: 'integer' }
  }
});

export const pluginPackagesTable = defineTable({
  name: 'plugin_packages',
  columns: {
    id: { type: 'text', primaryKey: true },
    tenant_id: { type: 'text' },
    source_namespace: { type: 'text' },
    package_key: { type: 'text' },
    version: { type: 'text' },
    digest: { type: 'text' },
    content_digest: { type: 'text', nullable: true },
    kind: { type: 'text' },
    trust: { type: 'text' },
    manifest: { type: 'json' },
    dependencies: { type: 'json' },
    status: { type: 'text' },
    created_at: { type: 'timestamp' }
  },
  unique: [['tenant_id', 'source_namespace', 'package_key', 'version']]
});

export const pluginInstallationsTable = defineTable({
  name: 'plugin_installations',
  columns: {
    id: { type: 'text', primaryKey: true },
    tenant_id: { type: 'text' },
    package_id: { type: 'text' },
    scope_kind: { type: 'text' },
    scope_id: { type: 'text', nullable: true },
    desired_state: { type: 'text' },
    observed_state: { type: 'text' },
    control_version: { type: 'integer' },
    effective_version: { type: 'integer' },
    idempotency_key: { type: 'text' },
    dependency_lock: { type: 'json' },
    activated_at: { type: 'timestamp', nullable: true },
    revoked_at: { type: 'timestamp', nullable: true },
    revoke_reason: { type: 'text', nullable: true },
    last_error: { type: 'text', nullable: true },
    created_at: { type: 'timestamp' },
    updated_at: { type: 'timestamp' }
  },
  unique: [['tenant_id', 'idempotency_key']],
  indexes: [{ name: 'plugin_installations_tenant_idx', columns: ['tenant_id', 'created_at', 'id'] }]
});

const companionColumns = {
  id: { type: 'text', primaryKey: true },
  tenant_id: { type: 'text' },
  record: { type: 'json' }
} as const;

export const pluginStandardRevisionsTable = defineTable({
  name: 'plugin_standard_revisions',
  columns: companionColumns,
  indexes: [{ name: 'plugin_standard_revision_tenant', columns: ['tenant_id'] }]
});
export const pluginStandardImportsTable = defineTable({
  name: 'plugin_standard_imports',
  columns: companionColumns
});
export const pluginStandardControlsTable = defineTable({
  name: 'plugin_standard_controls',
  columns: {
    ...companionColumns,
    phase: { type: 'text', nullable: true }
  },
  indexes: [
    { name: 'plugin_standard_control_tenant', columns: ['tenant_id'] },
    { name: 'plugin_standard_controls_phase', columns: ['phase', 'tenant_id', 'id'] }
  ]
});
export const pluginStandardAuditsTable = defineTable({
  name: 'plugin_standard_audits',
  columns: {
    ...companionColumns,
    lifecycle_target_id: { type: 'text', nullable: true, generated: true }
  },
  indexes: [
    { name: 'plugin_standard_audit_tenant', columns: ['tenant_id'] },
    { name: 'plugin_standard_audit_target', columns: ['tenant_id', 'lifecycle_target_id', 'id'] }
  ]
});

export const pluginComponentAdmissionsTable = defineTable({
  name: 'plugin_component_admissions',
  columns: {
    tenant_id: { type: 'text' },
    installation_id: { type: 'text' },
    component_id: { type: 'text' },
    package_id: { type: 'text' },
    package_key: { type: 'text' },
    package_digest: { type: 'text' },
    control_version: { type: 'integer' },
    resource_id: { type: 'text' },
    requires_code_approval: { type: 'integer' },
    code_approved: { type: 'integer' },
    user_scope_id: { type: 'text', nullable: true },
    assets: { type: 'json', nullable: true }
  },
  unique: [['tenant_id', 'installation_id', 'component_id']],
  indexes: [
    {
      name: 'plugin_component_admission_use',
      columns: ['tenant_id', 'package_key', 'component_id']
    }
  ]
});

export const standardPluginTables = [
  pluginStandardTenantsTable,
  pluginPackagesTable,
  pluginInstallationsTable,
  pluginStandardRevisionsTable,
  pluginStandardImportsTable,
  pluginStandardControlsTable,
  pluginStandardAuditsTable,
  pluginComponentAdmissionsTable
] as const;

export interface SqlStandardPluginStoreOptions {
  engine: StorageEngine;
  /** Holds a transition across owner IO outside any transaction; defaults to `engine`. */
  coordinator?: StorageEngine;
  /** The trusted host's owner of a tenant's plugin state. */
  ownerOf(tenantId: string): Promise<PluginOwner>;
  /** `local-owner`: an owner's plugin state is one tenant, as the desktop and mobile hosts keep it. */
  partition: 'local-owner' | 'tenant';
  /** Whether a transition held elsewhere is waited for or refused `operation_pending`. */
  transitions: 'wait' | 'try';
}

type Row = Record<string, EngineValue>;
type Reader = Pick<StorageTransaction, 'query'>;

const STANDARD_NAMESPACES = "('agent-plugins','bundle','keeco-manifest')";
const PACKAGE_COLUMNS = `id, tenant_id, source_namespace, package_key, version, digest, content_digest,
  kind, trust, manifest, dependencies, status, created_at`;
const INSTALLATION_COLUMNS = `id, tenant_id, package_id, scope_kind, scope_id, desired_state,
  observed_state, control_version, effective_version, idempotency_key, dependency_lock, activated_at,
  revoked_at, revoke_reason, last_error, created_at, updated_at`;
const COMPANIONS = [
  ['plugin_standard_revisions', 'revisions'],
  ['plugin_standard_imports', 'imports'],
  ['plugin_standard_controls', 'controls'],
  ['plugin_standard_audits', 'audits']
] as const;

const text = (value: EngineValue | undefined) => (value === null ? null : String(value));
const json = <T>(value: EngineValue | undefined): T => JSON.parse(String(value)) as T;

type PackageDocuments = Pick<PluginPackageRecord, 'manifest' | 'dependencies'>;

function toPackage(
  row: Row,
  documents: PackageDocuments = {
    manifest: json(row['manifest']),
    dependencies: json(row['dependencies'])
  }
): PluginPackageRecord {
  return {
    id: String(row['id']),
    tenantId: String(row['tenant_id']),
    sourceNamespace: String(row['source_namespace']),
    packageKey: String(row['package_key']),
    version: String(row['version']),
    digest: String(row['digest']),
    ...(typeof row['content_digest'] === 'string' ? { contentDigest: row['content_digest'] } : {}),
    kind: String(row['kind']),
    trust: String(row['trust']) as PluginPackageRecord['trust'],
    manifest: documents.manifest,
    dependencies: documents.dependencies,
    status: String(row['status']) as PluginPackageRecord['status'],
    createdAt: String(row['created_at'])
  };
}

function toInstallation(row: Row): PluginInstallationRecord {
  return {
    id: String(row['id']),
    tenantId: String(row['tenant_id']),
    packageId: String(row['package_id']),
    scopeKind: String(row['scope_kind']) as PluginInstallationRecord['scopeKind'],
    scopeId: text(row['scope_id']),
    desiredState: String(row['desired_state']) as PluginInstallationRecord['desiredState'],
    observedState: String(row['observed_state']) as PluginInstallationRecord['observedState'],
    controlVersion: Number(row['control_version']),
    effectiveVersion: Number(row['effective_version']),
    idempotencyKey: String(row['idempotency_key']),
    dependencyLock: json(row['dependency_lock']),
    activatedAt: text(row['activated_at']),
    revokedAt: text(row['revoked_at']),
    revokeReason: text(row['revoke_reason']),
    lastError: text(row['last_error']),
    createdAt: String(row['created_at']),
    updatedAt: String(row['updated_at'])
  };
}

const PAGE_ROWS = 1000;
const PAGE_CHARACTERS = 2 * 1024 * 1024;

/** A tenant's rows in id order, read in pages that stay within one SQLite worker result. */
async function pages(
  tx: Reader,
  tenantId: string,
  query: { select: string; from: string; filter?: string; size?: string; alias?: string }
): Promise<Row[]> {
  const id = `${query.alias ?? ''}id`;
  const where = `${query.alias ?? ''}tenant_id = ?${query.filter ? ` AND ${query.filter}` : ''}`;
  const rows: Row[] = [];
  for (let after = ''; ;) {
    // Only documents need a size pass. Fixed columns already fit the row limit.
    const selection = query.size ? `${id} AS id, ${query.size} AS size` : query.select;
    const { rows: page } = await tx.query(
      `SELECT ${selection} FROM ${query.from}
       WHERE ${where} AND ${id} > ? ORDER BY ${id} LIMIT ${PAGE_ROWS}`,
      [tenantId, after]
    );
    if (!query.size) rows.push(...page);
    else
      for (let start = 0; start < page.length;) {
        let end = start;
        let characters = Number(page[start]!['size']);
        while (
          end + 1 < page.length &&
          characters + Number(page[end + 1]!['size']) <= PAGE_CHARACTERS
        )
          characters += Number(page[++end]!['size']);
        const batch = await tx.query(
          `SELECT ${query.select} FROM ${query.from}
         WHERE ${where} AND ${id} >= ? AND ${id} <= ? ORDER BY ${id}`,
          [tenantId, page[start]!['id']!, page[end]!['id']!]
        );
        rows.push(...batch.rows);
        start = end + 1;
      }
    if (page.length < PAGE_ROWS) return rows;
    after = String(page.at(-1)!['id']);
  }
}

function freeze<T>(value: T): T {
  if (value && typeof value === 'object' && !Object.isFrozen(value)) {
    for (const child of Object.values(value)) freeze(child);
    Object.freeze(value);
  }
  return value;
}

/** A field that is the very array `checked` holds passed these checks for this tenant and owner. */
function validateState(
  state: StandardState,
  tenantId: string,
  ownerKey: string,
  checked?: Partial<StandardState>
): void {
  for (const field of Object.keys(state) as (keyof StandardState)[]) {
    const rows: readonly StandardState[keyof StandardState][number][] = state[field];
    if (rows === checked?.[field]) continue;
    if (rows.some((row) => row.tenantId !== tenantId))
      throw new StandardPluginError('conflict', 'Cross-partition standard state');
    if (
      field !== 'imports' &&
      field !== 'controls' &&
      field !== 'audits' &&
      state[field].some((row) => !row.owner || pluginOwnerKey(row.owner) !== ownerKey)
    )
      throw new StandardPluginError('conflict', 'Cross-owner plugin record');
    if (new Set(rows.map(recordId)).size !== rows.length)
      throw new StandardPluginError('conflict', 'Duplicate standard identity');
    if (
      (field === 'installations' || field === 'imports') &&
      new Set(state[field].map((row) => row.idempotencyKey)).size !== rows.length
    )
      throw new StandardPluginError('conflict', 'Duplicate idempotency key');
  }
}

type Companions = Pick<StandardState, 'revisions' | 'imports' | 'controls' | 'audits'>;
type Companion = Companions[keyof Companions][number];

function recordId(row: StandardState[keyof StandardState][number]): string {
  return 'id' in row ? row.id : 'packageId' in row ? row.packageId : row.installationId;
}

/** The order every host reads companion rows in, whatever its database collates by. */
function byRecordId(a: Companion, b: Companion): number {
  const left = recordId(a);
  const right = recordId(b);
  return left < right ? -1 : left > right ? 1 : 0;
}

const FIELDS = ['packages', 'installations', 'revisions', 'imports', 'controls', 'audits'] as const;

/**
 * The state a mutation works on: a field is copied when the mutation first
 * reaches for it, so `after` holds the committed array of every field it left alone.
 */
function draft(
  before: StandardState,
  hint?: StandardMutation
): { state: StandardState; after(): StandardState } {
  const copies: Partial<StandardState> = {};
  // Committed companion rows are deeply frozen. A lifecycle transition reads
  // existing revisions and only appends audits. Uploads update one job at a time.
  if (hint === 'lifecycle') {
    copies.revisions = before.revisions;
    copies.audits = before.audits.slice();
  } else if (hint) {
    copies.imports = before.imports.map((job) =>
      job.id === hint.importId ? structuredClone(job) : job
    );
  }
  const state = {} as StandardState;
  for (const field of FIELDS)
    Object.defineProperty(state, field, {
      enumerable: true,
      get: () => (copies[field] ??= structuredClone(before[field]) as never),
      set: (rows: StandardState[typeof field]) => Object.assign(copies, { [field]: rows })
    });
  return { state, after: () => ({ ...before, ...copies }) };
}

/** One tenant's standard plugin state as rows, on every host. The serving projection
 * `plugin_component_admissions` is rewritten in the transaction that changes what it derives from. */
export class SqlStandardPluginStore implements StandardPluginStore, PluginPlatformStore {
  readonly standardDurability = 'durable' as const;
  private readonly engine: StorageEngine;
  private readonly coordinator: StorageEngine;
  /**
   * The companion rows of the partition last read, as committed at `revision`.
   * Only `write` changes a companion row and it raises the revision in the same
   * commit, so rows remembered under a revision are that revision's rows. A
   * reader must take the revision from a partition row it holds.
   */
  private remembered:
    { tenantId: string; ownerKey: string; revision: number; companions: Companions } | undefined;
  /** A package row's manifest and dependencies never change once it is inserted. */
  private documents: { tenantId: string; byId: Map<string, PackageDocuments> } | undefined;

  constructor(private readonly options: SqlStandardPluginStoreOptions) {
    this.engine = options.engine;
    this.coordinator = options.coordinator ?? options.engine;
  }

  async ownerOf(tenantId: string): Promise<PluginOwner> {
    return pluginOwnerSchema.parse(await this.options.ownerOf(tenantId));
  }

  /** The tenant's partition row, refused when it belongs to another owner. */
  private async partition(db: Reader, tenantId: string, ownerKey: string) {
    const local = this.options.partition === 'local-owner';
    const rows = (
      await db.query(
        `SELECT tenant_id, owner_key, revision FROM plugin_standard_tenants
         WHERE tenant_id = ?${local ? ' OR owner_key = ?' : ''}`,
        local ? [tenantId, ownerKey] : [tenantId]
      )
    ).rows;
    for (const row of rows)
      if (
        row['tenant_id'] !== tenantId ||
        (row['owner_key'] !== null && row['owner_key'] !== ownerKey)
      )
        throw new StandardPluginError('conflict', 'Plugin owner partition changed');
    const row = rows[0];
    return row && { ownerKey: text(row['owner_key']), revision: Number(row['revision']) };
  }

  private remember(
    tenantId: string,
    ownerKey: string,
    revision: number,
    companions: Companions
  ): void {
    const current = this.remembered;
    if (current?.tenantId === tenantId && current.revision > revision) return;
    this.remembered = { tenantId, ownerKey, revision, companions };
  }

  private async companions(
    tx: Reader,
    tenantId: string,
    ownerKey: string,
    revision: number
  ): Promise<Companions> {
    const current = this.remembered;
    if (
      current?.tenantId === tenantId &&
      current.ownerKey === ownerKey &&
      current.revision === revision
    )
      return current.companions;
    const companions = emptyStandardState();
    for (const [table, field] of COMPANIONS) {
      const rows = await pages(tx, tenantId, {
        select: 'record',
        from: table,
        size: 'length(CAST(record AS TEXT))'
      });
      Object.assign(companions, {
        [field]: rows.map((row) => json<Companion>(row['record'])).sort(byRecordId)
      });
    }
    validateState(companions, tenantId, ownerKey);
    freeze(companions);
    this.remember(tenantId, ownerKey, revision, companions);
    return companions;
  }

  private async packages(tx: Reader, tenantId: string): Promise<PluginPackageRecord[]> {
    if (this.documents?.tenantId !== tenantId) this.documents = { tenantId, byId: new Map() };
    const known = this.documents.byId;
    const facts = `id, tenant_id, source_namespace, package_key, version, digest, kind, trust,
      status, created_at`;
    const filter = `source_namespace IN ${STANDARD_NAMESPACES}`;
    let rows = await pages(tx, tenantId, { select: facts, from: 'plugin_packages', filter });
    if (rows.some((row) => !known.has(String(row['id'])))) {
      rows = await pages(tx, tenantId, {
        select: `${facts}, manifest, dependencies`,
        from: 'plugin_packages',
        filter,
        size: 'length(CAST(manifest AS TEXT)) + length(CAST(dependencies AS TEXT))'
      });
      for (const row of rows)
        if (!known.has(String(row['id'])))
          known.set(
            String(row['id']),
            freeze({ manifest: json(row['manifest']), dependencies: json(row['dependencies']) })
          );
    }
    return rows.map((row) => toPackage(row, known.get(String(row['id']))));
  }

  /** `revision` is the partition row's, read while this transaction holds that row. */
  private async load(
    tx: Reader,
    tenantId: string,
    ownerKey: string,
    revision: number,
    selection?: StandardResourceSelection
  ): Promise<StandardState> {
    const companions = await this.companions(tx, tenantId, ownerKey, revision);
    const { revisions, imports, controls, audits } = companions;
    const state: StandardState = { ...emptyStandardState(), revisions, imports, controls, audits };
    if (selection === 'history') return state;
    const owners = new Map(state.revisions.map((row) => [row.packageId, row.owner]));
    const ownerFor = (packageId: string): PluginOwner => {
      const owner = owners.get(packageId);
      if (!owner || pluginOwnerKey(owner) !== ownerKey)
        throw new StandardPluginError('conflict', 'Plugin owner partition changed');
      return owner;
    };
    const created = (a: Row, b: Row) =>
      String(a['created_at']).localeCompare(String(b['created_at'])) ||
      String(a['id']).localeCompare(String(b['id']));
    const createdAt = (
      a: { createdAt: string; id: string },
      b: { createdAt: string; id: string }
    ) => a.createdAt.localeCompare(b.createdAt) || a.id.localeCompare(b.id);
    if (!selection)
      state.packages = (await this.packages(tx, tenantId))
        .sort(createdAt)
        .map((row) => ({ owner: ownerFor(row.id), ...row }));
    const query = {
      select: `i.id, i.tenant_id, i.package_id, i.scope_kind, i.scope_id, i.desired_state,
        i.observed_state, i.control_version, i.idempotency_key, i.activated_at, i.revoked_at,
        i.revoke_reason, i.last_error, i.created_at, i.updated_at`,
      from: `plugin_installations i
        JOIN plugin_packages p ON p.id = i.package_id AND p.tenant_id = i.tenant_id`,
      filter: `p.source_namespace IN ${STANDARD_NAMESPACES}`,
      alias: 'i.'
    };
    const installations =
      typeof selection === 'object'
        ? (
            await tx.query(
              `SELECT ${query.select} FROM ${query.from}
               WHERE i.tenant_id = ? AND i.id = ? AND ${query.filter}`,
              [tenantId, selection.installationId]
            )
          ).rows
        : await pages(tx, tenantId, query);
    state.installations = installations.sort(created).map((row) => ({
      owner: ownerFor(String(row['package_id'])),
      id: String(row['id']),
      tenantId: String(row['tenant_id']),
      packageId: String(row['package_id']),
      scopeKind: String(row['scope_kind']) as PluginInstallationRecord['scopeKind'],
      scopeId: text(row['scope_id']),
      desiredState: String(row['desired_state']) as PluginInstallationRecord['desiredState'],
      observedState: String(row['observed_state']) as PluginInstallationRecord['observedState'],
      controlVersion: Number(row['control_version']),
      idempotencyKey: String(row['idempotency_key']),
      activatedAt: text(row['activated_at']),
      revokedAt: text(row['revoked_at']),
      revokeReason: text(row['revoke_reason']),
      lastError: text(row['last_error']),
      createdAt: String(row['created_at']),
      updatedAt: String(row['updated_at'])
    }));
    validateState(state, tenantId, ownerKey, companions);
    return state;
  }

  private async snapshot(
    tenantId: string,
    selection?: StandardResourceSelection
  ): Promise<StandardState> {
    const ownerKey = pluginOwnerKey(await this.ownerOf(tenantId));
    return this.engine.transact(async (tx) => {
      if (!(await this.partition(tx, tenantId, ownerKey))) return emptyStandardState();
      // Every writer of the partition first writes this row, so the tables read below are one commit.
      const [held] = await tx.guard([
        {
          sql: 'SELECT revision FROM plugin_standard_tenants WHERE tenant_id = ?',
          params: [tenantId],
          expectRows: 1
        }
      ]);
      return this.load(tx, tenantId, ownerKey, Number(held!.rows[0]!['revision']), selection);
    });
  }

  async readStandard<T>(tenantId: string, read: (state: StandardState) => T): Promise<T> {
    return structuredClone(read(freeze(await this.snapshot(tenantId))));
  }

  async readStandardResources<T>(
    tenantId: string,
    selection: StandardResourceSelection,
    read: (state: StandardResourceView) => T
  ): Promise<T> {
    return structuredClone(read(freeze(await this.snapshot(tenantId, selection))));
  }

  async transactStandard<T>(
    tenantId: string,
    mutate: (state: StandardState) => T,
    hint?: StandardMutation
  ): Promise<T> {
    const ownerKey = pluginOwnerKey(await this.ownerOf(tenantId));
    const committed = await this.engine.transact(async (tx) => {
      if (!(await this.partition(tx, tenantId, ownerKey)))
        await tx.query(
          `INSERT INTO plugin_standard_tenants (tenant_id, owner_key, revision) VALUES (?, ?, 0)
           ON CONFLICT (tenant_id) DO NOTHING`,
          [tenantId, ownerKey]
        );
      // Written first by every writer of the partition, older processes included.
      await tx.query('UPDATE plugin_standard_tenants SET revision = revision WHERE tenant_id = ?', [
        tenantId
      ]);
      const partition = await this.partition(tx, tenantId, ownerKey);
      if (!partition) throw new StandardPluginError('conflict', 'Plugin owner partition changed');
      if (partition.ownerKey === null)
        await tx.query(
          'UPDATE plugin_standard_tenants SET owner_key = ? WHERE tenant_id = ? AND owner_key IS NULL',
          [ownerKey, tenantId]
        );
      const before = await this.load(tx, tenantId, ownerKey, partition.revision);
      const working = draft(before, hint);
      const output = structuredClone(mutate(working.state));
      const state = working.after();
      validateState(state, tenantId, ownerKey, before);
      const companions = await this.write(tx, tenantId, before, state);
      if (!companions) return { output };
      await tx.query(
        'UPDATE plugin_standard_tenants SET revision = revision + 1 WHERE tenant_id = ?',
        [tenantId]
      );
      return { output, companions, revision: partition.revision + 1 };
    });
    if (committed.companions)
      this.remember(tenantId, ownerKey, committed.revision, committed.companions);
    return committed.output;
  }

  /**
   * Writes what `mutate` changed and returns the companion rows as this commit
   * leaves them, or nothing when it changed nothing. Records are never removed.
   */
  private async write(
    tx: StorageTransaction,
    tenantId: string,
    before: StandardState,
    after: StandardState
  ): Promise<Companions | undefined> {
    for (const field of FIELDS) {
      if (after[field] === before[field]) continue;
      const ids = new Set(after[field].map(recordId));
      if (before[field].some((row) => !ids.has(recordId(row))))
        throw new StandardPluginError('conflict', 'Standard plugin records are never removed');
    }
    let changed = false;
    let admissions = false;
    const changes = <R extends object>(
      rows: readonly R[],
      old: readonly R[],
      id: (row: R) => string
    ) => {
      if (rows === old) return [];
      if (old.every((row, index) => rows[index] === row))
        return rows.slice(old.length).map((row) => ({ row, created: true }));
      const previous = new Map(old.map((row) => [id(row), row]));
      return rows.flatMap((row) => {
        const was = previous.get(id(row));
        return was === row || (was && JSON.stringify(was) === JSON.stringify(row))
          ? []
          : [{ row, created: was === undefined }];
      });
    };
    for (const { row, created } of changes(after.packages, before.packages, (row) => row.id)) {
      changed = admissions = true;
      if (created) {
        await tx.query(
          `INSERT INTO plugin_packages (id, tenant_id, source_namespace, package_key, version, digest,
             kind, trust, manifest, dependencies, status, created_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
          [
            row.id,
            tenantId,
            row.sourceNamespace,
            row.packageKey,
            row.version,
            row.digest,
            row.kind,
            row.trust,
            JSON.stringify(row.manifest),
            JSON.stringify(row.dependencies),
            row.status,
            row.createdAt
          ]
        );
        continue;
      }
      const old = before.packages.find((value) => value.id === row.id)!;
      if (JSON.stringify({ ...old, status: null }) !== JSON.stringify({ ...row, status: null }))
        throw new StandardPluginError('conflict', 'Plugin package identity is immutable');
      await tx.query('UPDATE plugin_packages SET status = ? WHERE tenant_id = ? AND id = ?', [
        row.status,
        tenantId,
        row.id
      ]);
    }
    for (const { row, created } of changes(
      after.installations,
      before.installations,
      (row) => row.id
    )) {
      changed = admissions = true;
      if (created) {
        await tx.query(
          `INSERT INTO plugin_installations (id, tenant_id, package_id, scope_kind, scope_id,
             desired_state, observed_state, control_version, effective_version, idempotency_key,
             dependency_lock, activated_at, revoked_at, revoke_reason, last_error, created_at, updated_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, 1, ?, '[]', ?, ?, ?, ?, ?, ?)`,
          [
            row.id,
            tenantId,
            row.packageId,
            row.scopeKind,
            row.scopeId,
            row.desiredState,
            row.observedState,
            row.controlVersion,
            row.idempotencyKey,
            row.activatedAt,
            row.revokedAt,
            row.revokeReason,
            row.lastError,
            row.createdAt,
            row.updatedAt
          ]
        );
        continue;
      }
      const old = before.installations.find((value) => value.id === row.id)!;
      const updated = await tx.query(
        `UPDATE plugin_installations SET package_id = ?, scope_kind = ?, scope_id = ?,
           desired_state = ?, observed_state = ?, control_version = ?, activated_at = ?,
           revoked_at = ?, revoke_reason = ?, last_error = ?, updated_at = ?
         WHERE id = ? AND tenant_id = ? AND control_version = ?`,
        [
          row.packageId,
          row.scopeKind,
          row.scopeId,
          row.desiredState,
          row.observedState,
          row.controlVersion,
          row.activatedAt,
          row.revokedAt,
          row.revokeReason,
          row.lastError,
          row.updatedAt,
          row.id,
          tenantId,
          old.controlVersion
        ]
      );
      if (updated.changes !== 1)
        throw new StandardPluginError(
          'cas_conflict',
          'Installation changed outside this transaction'
        );
    }
    const companions: Companions = {
      revisions: before.revisions,
      imports: before.imports,
      controls: before.controls,
      audits: before.audits
    };
    for (const [table, field] of COMPANIONS) {
      const stored = new Map<string, Companion>();
      for (const { row } of changes<Companion>(after[field], before[field], recordId)) {
        changed = true;
        if (field !== 'imports') admissions = true;
        const phase = field === 'controls';
        const record = JSON.stringify(row);
        stored.set(recordId(row), json<Companion>(record));
        const written = await tx.query(
          `INSERT INTO ${table} (id, tenant_id, record${phase ? ', phase' : ''})
           VALUES (?, ?, ?${phase ? ', ?' : ''})
           ON CONFLICT (id) DO UPDATE SET record = excluded.record${phase ? ', phase = excluded.phase' : ''}
           WHERE ${table}.tenant_id = excluded.tenant_id`,
          [
            recordId(row),
            tenantId,
            record,
            ...(phase ? [(row as StandardState['controls'][number]).phase] : [])
          ]
        );
        if (written.changes !== 1)
          throw new StandardPluginError('conflict', 'Companion row belongs to another tenant');
      }
      if (!stored.size) continue;
      // What a reader of this commit gets: the stored JSON, in companion order.
      const rows = (before[field] as readonly Companion[]).map((row) => {
        const id = recordId(row);
        const replaced = stored.get(id);
        stored.delete(id);
        return replaced ?? row;
      });
      rows.push(...stored.values());
      Object.assign(companions, { [field]: freeze(rows.sort(byRecordId)) });
    }
    if (admissions) await tx.transaction(componentAdmissions(tenantId, after));
    return changed ? freeze(companions) : undefined;
  }

  async contextRevision(tenantId: string): Promise<string> {
    const ownerKey = pluginOwnerKey(await this.ownerOf(tenantId));
    const partition = await this.partition(this.engine, tenantId, ownerKey);
    return JSON.stringify([ownerKey, tenantId, partition?.revision ?? 0]);
  }

  /** Batch scope lookup within the owner's partition. */
  async installationScopes(tenantId: string, installationIds: readonly string[]) {
    const ids = [...new Set(installationIds)];
    const scopes = new Map<string, { scopeKind: string; scopeId: string | null }>();
    const ownerKey = pluginOwnerKey(await this.ownerOf(tenantId));
    if (!(await this.partition(this.engine, tenantId, ownerKey)) || !ids.length) return scopes;
    const { rows } = await this.engine.query(
      `SELECT i.id, i.scope_kind, i.scope_id FROM plugin_installations i
       JOIN plugin_packages p ON p.id = i.package_id AND p.tenant_id = i.tenant_id
       WHERE i.tenant_id = ? AND p.source_namespace IN ${STANDARD_NAMESPACES}
         AND i.id IN (${ids.map(() => '?').join(', ')})`,
      [tenantId, ...ids]
    );
    for (const row of rows)
      scopes.set(String(row['id']), {
        scopeKind: String(row['scope_kind']),
        scopeId: text(row['scope_id'])
      });
    return scopes;
  }

  async installationScope(tenantId: string, installationId: string) {
    return (await this.installationScopes(tenantId, [installationId])).get(installationId) ?? null;
  }

  /**
   * The admission row that keeps `binding` usable, for `tx.guard` in each transaction
   * the use commits. A management request may revoke it while a consumer awaits IO.
   */
  async componentUseGuard(
    tenantId: string,
    binding: PluginComponentBinding
  ): Promise<GuardStatement & { params: EngineValue[] }> {
    const ownerKey = pluginOwnerKey(await this.ownerOf(tenantId));
    const partition = await this.partition(this.engine, tenantId, ownerKey);
    if (partition?.ownerKey !== ownerKey)
      throw new StandardPluginError('conflict', 'Plugin owner partition changed');
    return {
      sql: `SELECT tenant_id FROM plugin_component_admissions WHERE tenant_id = ?
        AND installation_id = ? AND package_id = ? AND control_version = ? AND component_id = ?
        AND resource_id = ? AND package_key = ? AND package_digest = ?
        AND (requires_code_approval = 0 OR code_approved = 1)`,
      params: [
        tenantId,
        binding.installationId,
        binding.packageId,
        binding.controlVersion,
        binding.componentId,
        binding.resourceId,
        binding.packageKey,
        binding.packageDigest
      ],
      expectRows: 1
    };
  }

  /** Discovery context; it never grants use. */
  async userComponentContext(tenantId: string, subjectId: string) {
    return this.readStandard(tenantId, (state) => {
      const context = new Map<string, PluginComponentBinding | null>();
      const revisions = new Map(state.revisions.map((row) => [row.packageId, row]));
      const controls = new Map(state.controls.map((row) => [row.installationId, row]));
      const packages = new Map(state.packages.map((row) => [row.id, row]));
      const approvals = new Map<string, boolean>();
      for (const audit of state.audits)
        if (['code_approved', 'code_revoked'].includes(audit.action))
          approvals.set(
            JSON.stringify([audit.detail.packageId, audit.detail.digest]),
            audit.action === 'code_approved'
          );
      for (const installation of state.installations) {
        const control = controls.get(installation.id);
        const revision = revisions.get(installation.packageId);
        const pkg = packages.get(installation.packageId);
        if (
          installation.scopeKind !== 'user' ||
          installation.scopeId !== subjectId ||
          installation.desiredState !== 'enabled' ||
          installation.revokedAt !== null ||
          !['active', 'partially_active'].includes(installation.observedState) ||
          control?.phase !== 'idle' ||
          !revision ||
          pkg?.status !== 'available' ||
          !approvals.get(JSON.stringify([pkg.id, revision.digest]))
        )
          continue;
        const component = revision.components.find((row) => row.id === 'host');
        const acquisition = control.acquisitions.find((row) => row.componentId === 'host');
        if (
          component?.kind !== 'bundle-host' ||
          !acquisition?.resourceId ||
          acquisition.released ||
          acquisition.failure ||
          acquisition.controlVersion !== installation.controlVersion ||
          acquisition.packageId !== pkg.id
        )
          continue;
        context.set(
          pkg.packageKey,
          context.has(pkg.packageKey)
            ? null
            : pluginComponentBindingSchema.parse({
                installationId: installation.id,
                packageId: pkg.id,
                packageKey: pkg.packageKey,
                packageDigest: revision.digest,
                controlVersion: installation.controlVersion,
                componentId: component.id,
                resourceId: acquisition.resourceId
              })
        );
      }
      return context;
    });
  }

  /** Invocation reads the live admission; the discovery context never grants use. */
  async resolveUserComponent(
    tenantId: string,
    subjectId: string,
    packageKey: string,
    componentId: string,
    installationId?: string,
    owner?: PluginOwner
  ): Promise<{ binding: PluginComponentBinding; assets: StandardAssetRecord[] } | null> {
    const ownerKey = pluginOwnerKey(owner ?? (await this.ownerOf(tenantId)));
    const { rows } = await this.engine.query(
      `SELECT a.installation_id, a.package_id, a.package_key, a.package_digest, a.control_version,
         a.component_id, a.resource_id, a.assets
       FROM plugin_component_admissions a
       JOIN plugin_standard_tenants t ON t.tenant_id = a.tenant_id
       WHERE t.owner_key = ? AND a.tenant_id = ? AND a.package_key = ? AND a.component_id = ?
         AND a.user_scope_id = ? AND a.assets IS NOT NULL
         AND (a.requires_code_approval = 0 OR a.code_approved = 1)
         ${installationId ? 'AND a.installation_id = ?' : ''}`,
      [
        ownerKey,
        tenantId,
        packageKey,
        componentId,
        subjectId,
        ...(installationId ? [installationId] : [])
      ]
    );
    if (rows.length > 1) throw new StandardPluginError('conflict', 'Ambiguous plugin contribution');
    const row = rows[0];
    if (!row) return null;
    return {
      binding: pluginComponentBindingSchema.parse({
        installationId: row['installation_id'],
        packageId: row['package_id'],
        packageKey: row['package_key'],
        packageDigest: row['package_digest'],
        controlVersion: Number(row['control_version']),
        componentId: row['component_id'],
        resourceId: row['resource_id']
      }),
      assets: json<StandardAssetRecord[]>(row['assets'])
    };
  }

  /** Serializes owner IO for one installation across processes. Given the caller's
   * transaction, the lock is that transaction's and ends with it. */
  async withStandardTransitionLock<T>(
    tenantId: string,
    installationId: string,
    run: () => Promise<T>,
    tx?: StorageTransaction
  ): Promise<T> {
    const key = `standard-release/${JSON.stringify([tenantId, installationId])}`;
    if (tx) {
      await tx.lock(key);
      return run();
    }
    if (this.options.transitions === 'wait') return this.coordinator.coordinate(key, run);
    const attempt = await this.coordinator.tryCoordinate(key, run);
    if (!attempt.held)
      throw new StandardPluginError('operation_pending', 'Transition is owned by another process');
    return attempt.value;
  }

  async pendingStandardTransitions(
    limit: number,
    after?: { tenantId: string; installationId: string }
  ): Promise<{ tenantId: string; installationId: string }[]> {
    if (!Number.isSafeInteger(limit) || limit < 1 || limit > 1000)
      throw new RangeError('Invalid transition scan limit');
    const read = (cursor?: typeof after) =>
      this.engine.query(
        `SELECT tenant_id, id FROM plugin_standard_controls
         WHERE phase IN ('activating', 'activation_failed', 'releasing')
         ${cursor ? 'AND (tenant_id > ? OR (tenant_id = ? AND id > ?))' : ''}
         ORDER BY tenant_id, id LIMIT ?`,
        cursor ? [cursor.tenantId, cursor.tenantId, cursor.installationId, limit] : [limit]
      );
    let { rows } = await read(after);
    if (!rows.length && after) ({ rows } = await read());
    return rows.map((row) => ({
      tenantId: String(row['tenant_id']),
      installationId: String(row['id'])
    }));
  }

  async activeStandardInstallations(
    limit: number,
    after?: { tenantId: string; installationId: string },
    packageKeys?: readonly string[]
  ): Promise<{ tenantId: string; installationId: string }[]> {
    if (!Number.isSafeInteger(limit) || limit < 1 || limit > 1000)
      throw new RangeError('Invalid scan limit');
    if (packageKeys?.length === 0) return [];
    const { rows } = await this.engine.query(
      `SELECT i.tenant_id, i.id FROM plugin_installations i
       JOIN plugin_packages p ON p.id = i.package_id AND p.tenant_id = i.tenant_id
       WHERE p.source_namespace IN ${STANDARD_NAMESPACES} AND i.desired_state = 'enabled'
         AND i.observed_state IN ('active', 'partially_active')
         ${packageKeys ? `AND p.package_key IN (${packageKeys.map(() => '?').join(',')})` : ''}
         ${after ? 'AND (i.tenant_id > ? OR (i.tenant_id = ? AND i.id > ?))' : ''}
       ORDER BY i.tenant_id, i.id LIMIT ?`,
      [
        ...(packageKeys ?? []),
        ...(after ? [after.tenantId, after.tenantId, after.installationId] : []),
        limit
      ]
    );
    return rows.map((row) => ({
      tenantId: String(row['tenant_id']),
      installationId: String(row['id'])
    }));
  }

  async insertPackage(record: PluginPackageRecord): Promise<void> {
    await this.engine.query(
      `INSERT INTO plugin_packages (${PACKAGE_COLUMNS}) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [
        record.id,
        record.tenantId,
        record.sourceNamespace,
        record.packageKey,
        record.version,
        record.digest,
        record.contentDigest ?? null,
        record.kind,
        record.trust,
        JSON.stringify(record.manifest),
        JSON.stringify(record.dependencies),
        record.status,
        record.createdAt
      ]
    );
  }

  /** Seals the installed content identity, which every later enable locates content by. */
  async sealContentDigest(tenantId: string, packageId: string, contentDigest: string) {
    const result = await this.engine.query(
      'UPDATE plugin_packages SET content_digest = ? WHERE tenant_id = ? AND id = ?',
      [contentDigest, tenantId, packageId]
    );
    if (result.changes !== 1)
      throw new PluginPlatformError(
        'plugin_not_found',
        `plugin package ${packageId} not found for content sealing`
      );
  }

  async findPackage(tenantId: string, id: string) {
    const { rows } = await this.engine.query(
      `SELECT ${PACKAGE_COLUMNS} FROM plugin_packages WHERE tenant_id = ? AND id = ?`,
      [tenantId, id]
    );
    return rows[0] ? toPackage(rows[0]) : undefined;
  }

  async findPackageVersion(
    tenantId: string,
    sourceNamespace: string,
    packageKey: string,
    version: string
  ) {
    const { rows } = await this.engine.query(
      `SELECT ${PACKAGE_COLUMNS} FROM plugin_packages
       WHERE tenant_id = ? AND source_namespace = ? AND package_key = ? AND version = ?`,
      [tenantId, sourceNamespace, packageKey, version]
    );
    return rows[0] ? toPackage(rows[0]) : undefined;
  }

  async listPackages(tenantId: string) {
    const { rows } = await this.engine.query(
      `SELECT ${PACKAGE_COLUMNS} FROM plugin_packages WHERE tenant_id = ? ORDER BY id`,
      [tenantId]
    );
    return rows.map((row) => toPackage(row));
  }

  async insertInstallation(record: PluginInstallationRecord): Promise<void> {
    await this.engine.transact(async (tx) => {
      const pkg = (
        await tx.query(
          'SELECT source_namespace, package_key FROM plugin_packages WHERE tenant_id = ? AND id = ?',
          [record.tenantId, record.packageId]
        )
      ).rows[0];
      if (!pkg) throw new PluginPlatformError('plugin_not_found', 'package not found');
      // Installs on separate processes serialize per package key through the duplicate check and INSERT.
      await tx.lock(
        `plugin-install/${JSON.stringify([record.tenantId, pkg['source_namespace'], pkg['package_key']])}`
      );
      const existing = (
        await tx.query(
          `SELECT i.id FROM plugin_installations i
           JOIN plugin_packages p ON p.id = i.package_id AND p.tenant_id = i.tenant_id
           WHERE i.tenant_id = ? AND p.source_namespace = ? AND p.package_key = ?
             AND i.observed_state <> 'tombstoned'
           LIMIT 1`,
          [record.tenantId, pkg['source_namespace'] ?? null, pkg['package_key'] ?? null]
        )
      ).rows[0];
      if (existing)
        throw new PluginPlatformError(
          'plugin_conflict',
          `${String(pkg['source_namespace'])}/${String(pkg['package_key'])} is already installed (${String(existing['id'])})`
        );
      await tx.query(
        `INSERT INTO plugin_installations (id, tenant_id, package_id, scope_kind, scope_id,
           desired_state, observed_state, control_version, effective_version, idempotency_key,
           dependency_lock, activated_at, revoked_at, revoke_reason, last_error, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        [
          record.id,
          record.tenantId,
          record.packageId,
          record.scopeKind,
          record.scopeId,
          record.desiredState,
          record.observedState,
          record.controlVersion,
          record.effectiveVersion ?? record.controlVersion,
          record.idempotencyKey,
          JSON.stringify(record.dependencyLock ?? []),
          record.activatedAt,
          record.revokedAt,
          record.revokeReason,
          record.lastError,
          record.createdAt,
          record.updatedAt
        ]
      );
    });
  }

  async findInstallation(tenantId: string, id: string) {
    const { rows } = await this.engine.query(
      `SELECT ${INSTALLATION_COLUMNS} FROM plugin_installations WHERE tenant_id = ? AND id = ?`,
      [tenantId, id]
    );
    return rows[0] ? toInstallation(rows[0]) : undefined;
  }

  async findInstallationByIdempotencyKey(tenantId: string, idempotencyKey: string) {
    const { rows } = await this.engine.query(
      `SELECT ${INSTALLATION_COLUMNS} FROM plugin_installations
       WHERE tenant_id = ? AND idempotency_key = ?`,
      [tenantId, idempotencyKey]
    );
    return rows[0] ? toInstallation(rows[0]) : undefined;
  }

  async updateInstallation(
    tenantId: string,
    id: string,
    expectedControlVersion: number,
    patch: InstallationPatch
  ): Promise<boolean> {
    const sets = ['control_version = control_version + 1', 'updated_at = ?'];
    const params: EngineValue[] = [patch.updatedAt];
    const fields = [
      ['desired_state', patch.desiredState],
      ['observed_state', patch.observedState],
      ['activated_at', patch.activatedAt],
      ['revoked_at', patch.revokedAt],
      ['revoke_reason', patch.revokeReason],
      ['last_error', patch.lastError]
    ] as const;
    for (const [column, value] of fields)
      if (value !== undefined) {
        sets.push(`${column} = ?`);
        params.push(value);
      }
    const result = await this.engine.query(
      `UPDATE plugin_installations SET ${sets.join(', ')}
       WHERE tenant_id = ? AND id = ? AND control_version = ?`,
      [...params, tenantId, id, expectedControlVersion]
    );
    return result.changes === 1;
  }

  /** Enable and release reserve under one tenant lock: per-row CAS cannot keep a
   * dependency from being released while a dependent activates. */
  private reservation(
    tenantId: string,
    id: string,
    expectedControlVersion: number,
    decide: (tx: StorageTransaction, installation: PluginInstallationRecord) => Promise<boolean>
  ): Promise<boolean> {
    return this.engine.transact(async (tx) => {
      await tx.lock(`plugin-lifecycle/${tenantId}`);
      const locked = await tx.query(
        'UPDATE plugin_installations SET updated_at = updated_at WHERE tenant_id = ? AND id = ?',
        [tenantId, id]
      );
      if (locked.changes !== 1) return false;
      const row = (
        await tx.query(
          `SELECT ${INSTALLATION_COLUMNS} FROM plugin_installations WHERE tenant_id = ? AND id = ?`,
          [tenantId, id]
        )
      ).rows[0];
      const installation = row && toInstallation(row);
      if (!installation || installation.controlVersion !== expectedControlVersion) return false;
      return decide(tx, installation);
    });
  }

  async reserveEnable(
    tenantId: string,
    id: string,
    expectedControlVersion: number,
    updatedAt: string
  ): Promise<boolean> {
    return this.reservation(tenantId, id, expectedControlVersion, async (tx, installation) => {
      for (const entry of installation.dependencyLock ?? []) {
        if (entry.packageId === installation.packageId) continue;
        const scoped =
          installation.scopeId === null
            ? 'scope_id IS NULL'
            : 'scope_id IS NOT NULL AND scope_id = ?';
        const live = await tx.query(
          `SELECT id FROM plugin_installations
           WHERE tenant_id = ? AND package_id = ?
             AND desired_state = 'enabled' AND observed_state = 'active'
             AND revoked_at IS NULL
             AND (scope_kind = 'tenant' OR (scope_kind = ? AND ${scoped}))
           LIMIT 1`,
          [
            tenantId,
            entry.packageId,
            installation.scopeKind,
            ...(installation.scopeId === null ? [] : [installation.scopeId])
          ]
        );
        if (!live.rows[0])
          throw new PluginPlatformError(
            'plugin_dependency_missing',
            `dependency ${entry.sourceNamespace}/${entry.packageKey}@${entry.version} is not active in this scope`
          );
      }
      const reserved = await tx.query(
        `UPDATE plugin_installations
         SET desired_state = 'enabled', observed_state = 'activating',
             activated_at = NULL, last_error = NULL,
             control_version = control_version + 1, updated_at = ?
         WHERE tenant_id = ? AND id = ? AND control_version = ?`,
        [updatedAt, tenantId, id, expectedControlVersion]
      );
      return reserved.changes === 1;
    });
  }

  async reserveRelease(
    tenantId: string,
    id: string,
    expectedControlVersion: number,
    updatedAt: string,
    desiredState?: 'disabled' | 'uninstalled',
    revokeReason?: string | null
  ): Promise<boolean> {
    return this.reservation(tenantId, id, expectedControlVersion, async (tx, installation) => {
      const dependency = (
        await tx.query(
          'SELECT source_namespace, package_key, version FROM plugin_packages WHERE tenant_id = ? AND id = ?',
          [tenantId, installation.packageId]
        )
      ).rows[0];
      if (!dependency) return false;
      const scoped =
        installation.scopeKind === 'tenant'
          ? ''
          : installation.scopeId === null
            ? 'AND i.scope_kind = ? AND i.scope_id IS NULL'
            : 'AND i.scope_kind = ? AND i.scope_id IS NOT NULL AND i.scope_id = ?';
      const dependents = await tx.query(
        `SELECT i.id, i.package_id, i.dependency_lock, p.source_namespace, p.package_key, p.dependencies
         FROM plugin_installations i
         JOIN plugin_packages p ON p.id = i.package_id AND p.tenant_id = i.tenant_id
         WHERE i.tenant_id = ? AND i.id <> ?
           AND i.desired_state = 'enabled'
           AND i.observed_state IN ('activating', 'active', 'releasing', 'failed')
           AND i.revoked_at IS NULL ${scoped}`,
        [
          tenantId,
          id,
          ...(installation.scopeKind === 'tenant'
            ? []
            : [
                installation.scopeKind,
                ...(installation.scopeId === null ? [] : [installation.scopeId])
              ])
        ]
      );
      for (const candidate of dependents.rows) {
        const lock = json<PluginInstallationRecord['dependencyLock']>(candidate['dependency_lock']);
        const declared = json<PluginPackageRecord['dependencies']>(candidate['dependencies']);
        const pinned = lock?.some(
          (entry) =>
            entry.packageId === installation.packageId &&
            entry.packageId !== candidate['package_id']
        );
        const legacy =
          !lock?.length &&
          declared.some(
            (entry) =>
              entry.sourceNamespace === dependency['source_namespace'] &&
              entry.packageKey === dependency['package_key'] &&
              (entry.version === undefined || entry.version === dependency['version'])
          );
        if (pinned || legacy)
          throw new PluginPlatformError(
            'plugin_dependency_conflict',
            `plugin ${String(candidate['source_namespace'])}/${String(candidate['package_key'])} requires this installation`
          );
      }
      const reserved = await tx.query(
        `UPDATE plugin_installations
         SET observed_state = 'releasing', control_version = control_version + 1,
             desired_state = COALESCE(CAST(? AS TEXT), desired_state),
             revoke_reason = CASE WHEN CAST(? AS TEXT) IS NULL THEN revoke_reason ELSE ? END,
             updated_at = ?
         WHERE tenant_id = ? AND id = ? AND control_version = ?`,
        [
          desiredState ?? null,
          desiredState ?? null,
          revokeReason ?? null,
          updatedAt,
          tenantId,
          id,
          expectedControlVersion
        ]
      );
      return reserved.changes === 1;
    });
  }

  async listInstallations(tenantId: string) {
    const { rows } = await this.engine.query(
      `SELECT ${INSTALLATION_COLUMNS} FROM plugin_installations
       WHERE tenant_id = ? ORDER BY created_at, id`,
      [tenantId]
    );
    return rows.map(toInstallation);
  }
}

/** The serving projection of `state`: what an admitted use is checked against when it commits. */
function componentAdmissions(tenantId: string, state: StandardState) {
  const statements: EngineStatement[] = [
    { sql: 'DELETE FROM plugin_component_admissions WHERE tenant_id = ?', params: [tenantId] }
  ];
  for (const installation of state.installations) {
    const control = state.controls.find((entry) => entry.installationId === installation.id);
    const revision = state.revisions.find((entry) => entry.packageId === installation.packageId);
    const pkg = state.packages.find((entry) => entry.id === installation.packageId);
    if (
      installation.desiredState !== 'enabled' ||
      !['active', 'partially_active'].includes(installation.observedState) ||
      control?.phase !== 'idle' ||
      !revision ||
      pkg?.status !== 'available'
    )
      continue;
    const approved =
      state.audits.findLast(
        (audit) =>
          ['code_approved', 'code_revoked'].includes(audit.action) &&
          audit.detail.packageId === pkg.id &&
          audit.detail.digest === revision.digest
      )?.action === 'code_approved';
    for (const acquisition of control.acquisitions) {
      const component = revision.components.find((entry) => entry.id === acquisition.componentId);
      if (
        !component ||
        acquisition.released ||
        !acquisition.resourceId ||
        acquisition.failure ||
        acquisition.controlVersion !== installation.controlVersion ||
        acquisition.packageId !== pkg.id
      )
        continue;
      statements.push({
        sql: `INSERT INTO plugin_component_admissions (tenant_id, installation_id, component_id,
            package_id, package_key, package_digest, control_version, resource_id,
            requires_code_approval, code_approved, user_scope_id, assets)
          VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        params: [
          tenantId,
          installation.id,
          component.id,
          pkg.id,
          pkg.packageKey,
          revision.digest,
          installation.controlVersion,
          acquisition.resourceId,
          ['bundle-host', 'client-module', 'model-service'].includes(component.kind) ? 1 : 0,
          approved ? 1 : 0,
          installation.scopeKind === 'user' ? installation.scopeId : null,
          JSON.stringify(
            revision.assets.filter((asset) => component.assetPaths.includes(asset.path))
          )
        ]
      });
    }
  }
  return statements;
}
