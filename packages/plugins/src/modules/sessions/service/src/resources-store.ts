import {
  StorageEngineError,
  applyDomainMigrations,
  defineTable,
  ownsExecution,
  sqliteEngine,
  type DomainMigrationDatabase,
  type EngineStatement,
  type EngineValue,
  type StorageEngine
} from '@keeco/storage/driver';
import type {
  DeliveryManifest,
  SessionResourceLink,
  SessionResourceRelation
} from '@keeco/contracts';
import { canonicalJson } from './canonical-json.js';
import { pendingDeliveryTargetsQuery, type DeliveryRecoveryCursor } from './delivery-recovery.js';
import type { SessionDeliveryStore } from './delivery.js';
import type { SessionTenantScope } from './ports.js';
import type {
  ResourceLinkInput,
  SessionResourceStore,
  ValidationSnapshotEntry
} from './resources.js';

export const sessionResourceLinksTable = defineTable({
  name: 'session_resource_links',
  columns: {
    id: { type: 'text', primaryKey: true },
    tenant_id: { type: 'text' },
    session_id: { type: 'text' },
    relation: { type: 'text' },
    resource_id: { type: 'text' },
    version_ref: { type: 'text' },
    source_ref: { type: 'text' },
    audience: { type: 'text' },
    source_input_seq: { type: 'integer', nullable: true },
    answering_input_seq: { type: 'integer', nullable: true },
    linked_at: { type: 'timestamp' },
    unlinked_at: { type: 'timestamp', nullable: true }
  },
  unique: [['session_id', 'relation', 'resource_id', 'version_ref', 'source_ref']]
});

export const artifactValidationsTable = defineTable({
  name: 'artifact_validations',
  columns: {
    tenant_id: { type: 'text' },
    session_id: { type: 'text' },
    resource_id: { type: 'text' },
    version_ref: { type: 'text' },
    state: { type: 'text' },
    validated_against: { type: 'json' },
    failure: { type: 'text', nullable: true },
    validated_by: { type: 'text' },
    validated_at: { type: 'timestamp' }
  },
  unique: [['session_id', 'resource_id', 'version_ref']]
});

/** The `toContentRef` of every entry in a validation's dependency snapshot. */
export const artifactValidationDependenciesTable = defineTable({
  name: 'artifact_validation_dependencies',
  columns: {
    session_id: { type: 'text' },
    resource_id: { type: 'text' },
    version_ref: { type: 'text' },
    to_content_ref: { type: 'text' }
  },
  unique: [['session_id', 'resource_id', 'version_ref', 'to_content_ref']],
  indexes: [
    {
      name: 'artifact_validation_dependencies_ref_idx',
      columns: ['session_id', 'to_content_ref']
    }
  ]
});

/** One row per claimed (manifest, target): the claim executes that target at most once. */
export const sessionDeliveryClaimsTable = defineTable({
  name: 'session_delivery_claims',
  columns: {
    manifest_id: { type: 'text' },
    target_id: { type: 'text' }
  },
  unique: [['manifest_id', 'target_id']]
});

/** The outcome of each receipt in a manifest's `receipts`, one per target. */
export const sessionDeliveryReceiptsTable = defineTable({
  name: 'session_delivery_receipts',
  columns: {
    manifest_id: { type: 'text' },
    target_id: { type: 'text' },
    outcome: { type: 'text' }
  },
  unique: [['manifest_id', 'target_id']]
});

export const sessionDeliveryManifestsTable = defineTable({
  name: 'session_delivery_manifests',
  columns: {
    id: { type: 'text', primaryKey: true },
    tenant_id: { type: 'text' },
    session_id: { type: 'text' },
    items: { type: 'json' },
    targets: { type: 'json' },
    status: { type: 'text' },
    receipts: { type: 'json' },
    execution_scope: { type: 'text', nullable: true },
    source_input_seq: { type: 'integer', nullable: true },
    answering_input_seq: { type: 'integer', nullable: true },
    approved_by: { type: 'text', nullable: true },
    created_at: { type: 'timestamp' },
    updated_at: { type: 'timestamp' }
  }
});

type Row = Record<string, EngineValue>;

const instant = (value: EngineValue | undefined): string => new Date(String(value)).toISOString();
const sequence = (value: EngineValue | undefined): number | null =>
  value === null || value === undefined ? null : Number(value);

const toLink = (row: Row): SessionResourceLink => {
  const sourceInputSeq = sequence(row['source_input_seq']);
  const answeringInputSeq = sequence(row['answering_input_seq']);
  return {
    linkId: String(row['id']),
    sessionId: String(row['session_id']),
    relation: row['relation'] as SessionResourceRelation,
    resourceId: String(row['resource_id']),
    versionRef: String(row['version_ref']),
    sourceRef: String(row['source_ref']),
    audience: row['audience'] as SessionResourceLink['audience'],
    ...(sourceInputSeq !== null ? { sourceInputSeq } : {}),
    ...(answeringInputSeq !== null ? { answeringInputSeq } : {}),
    linkedAt: instant(row['linked_at']),
    unlinkedAt:
      row['unlinked_at'] === null || row['unlinked_at'] === undefined
        ? null
        : instant(row['unlinked_at'])
  };
};

const LINK_COLUMNS = `id,session_id,relation,resource_id,version_ref,source_ref,audience,
  source_input_seq,answering_input_seq,linked_at,unlinked_at`;

const MANIFEST_COLUMNS = `id,session_id,items,targets,status,receipts,approved_by,
  source_input_seq,answering_input_seq`;

const toManifest = (row: Row): DeliveryManifest => ({
  sourceInputSeq: sequence(row['source_input_seq']),
  answeringInputSeq: sequence(row['answering_input_seq']),
  manifestId: String(row['id']),
  approvedBy: row['approved_by'] === null ? null : String(row['approved_by']),
  sessionId: String(row['session_id']),
  items: JSON.parse(String(row['items'])) as DeliveryManifest['items'],
  targets: JSON.parse(String(row['targets'])) as DeliveryManifest['targets'],
  status: row['status'] as DeliveryManifest['status'],
  receipts: JSON.parse(String(row['receipts'])) as DeliveryManifest['receipts']
});

const expectationFailed = (error: unknown) =>
  error instanceof StorageEngineError && error.code === 'engine_expectation_failed';

/**
 * Session resource links, validation states and delivery manifests on every
 * host; the host supplies the engine. Bytes never land here: (resourceId,
 * versionRef) reference the artifact and document authorities.
 *
 * A manifest executes only on the host that owns its `execution_scope`, so a
 * row created by another service stays readable and is never delivered here.
 */
export class SqlSessionResourceStore implements SessionResourceStore, SessionDeliveryStore {
  private eventLogReady = false;
  constructor(private readonly engine: StorageEngine) {}

  // ---- resource links -----------------------------------------------------------------

  async insertLink(
    scope: SessionTenantScope,
    input: ResourceLinkInput & { sessionId: string; linkId: string; now: Date }
  ): Promise<{ outcome: 'linked' | 'duplicate'; link: SessionResourceLink }> {
    const inserted = await this.engine.query(
      `INSERT INTO session_resource_links
         (id, tenant_id, session_id, relation, resource_id, version_ref, source_ref, audience,
          linked_at, source_input_seq, answering_input_seq)
       VALUES (?,?,?,?,?,?,?,?,?,?,?)
       ON CONFLICT (session_id, relation, resource_id, version_ref, source_ref) DO NOTHING
       RETURNING ${LINK_COLUMNS}`,
      [
        input.linkId,
        scope.tenantId,
        input.sessionId,
        input.relation,
        input.resourceId,
        input.versionRef,
        input.sourceRef,
        input.audience,
        input.now.toISOString(),
        input.sourceInputSeq ?? null,
        input.answeringInputSeq ?? null
      ]
    );
    if (inserted.rows.length === 1) return { outcome: 'linked', link: toLink(inserted.rows[0]!) };
    const existing = await this.engine.query(
      `SELECT ${LINK_COLUMNS} FROM session_resource_links
        WHERE session_id=? AND relation=? AND resource_id=? AND version_ref=? AND source_ref=?
          AND tenant_id=?`,
      [
        input.sessionId,
        input.relation,
        input.resourceId,
        input.versionRef,
        input.sourceRef,
        scope.tenantId
      ]
    );
    // The unique key is the identity: a concurrent inserter won, and the
    // duplicate branch must return that exact stored row.
    return { outcome: 'duplicate', link: toLink(existing.rows[0]!) };
  }

  async unlinkLink(
    scope: SessionTenantScope,
    sessionId: string,
    linkId: string,
    now: Date
  ): Promise<SessionResourceLink | null> {
    const updated = await this.engine.query(
      `UPDATE session_resource_links SET unlinked_at=?
        WHERE id=? AND session_id=? AND tenant_id=? AND unlinked_at IS NULL
       RETURNING ${LINK_COLUMNS}`,
      [now.toISOString(), linkId, sessionId, scope.tenantId]
    );
    return updated.rows.length === 1 ? toLink(updated.rows[0]!) : null;
  }

  async listLinks(
    scope: SessionTenantScope,
    sessionId: string,
    filter?: { relation?: SessionResourceRelation; activeOnly?: boolean }
  ): Promise<SessionResourceLink[]> {
    const relation = filter?.relation ?? null;
    const result = await this.engine.query(
      `SELECT ${LINK_COLUMNS} FROM session_resource_links WHERE session_id=? AND tenant_id=?
         AND (CAST(? AS TEXT) IS NULL OR relation=?)
         AND (?=0 OR unlinked_at IS NULL)
       ORDER BY linked_at, id`,
      [sessionId, scope.tenantId, relation, relation, filter?.activeOnly ? 1 : 0]
    );
    return result.rows.map(toLink);
  }

  async isResourceLinked(tenantId: string, resourceIds: readonly string[]): Promise<boolean> {
    const ids = [...new Set(resourceIds)].slice(0, 64);
    if (!ids.length) return false;
    const result = await this.engine.query(
      `SELECT 1 AS linked FROM session_resource_links
        WHERE tenant_id=? AND unlinked_at IS NULL
          AND resource_id IN (${ids.map(() => '?').join(',')}) LIMIT 1`,
      [tenantId, ...ids]
    );
    return result.rows.length > 0;
  }

  async upsertValidation(input: {
    tenantId: string;
    sessionId: string;
    resourceId: string;
    versionRef: string;
    state: 'unverified' | 'verified' | 'stale' | 'failed';
    validatedAgainst: readonly ValidationSnapshotEntry[];
    failure?: string;
    validatedBy: string;
    now: Date;
  }): Promise<void> {
    const key = [input.sessionId, input.resourceId, input.versionRef];
    const refs = new Set(
      input.validatedAgainst
        .map((entry) => entry.toContentRef)
        .filter((ref): ref is string => typeof ref === 'string')
    );
    await this.engine.transaction([
      {
        sql: `INSERT INTO artifact_validations
          (tenant_id, session_id, resource_id, version_ref, state, validated_against, failure, validated_by, validated_at)
          VALUES (?,?,?,?,?,?,?,?,?)
          ON CONFLICT (session_id, resource_id, version_ref) DO UPDATE SET
            state=excluded.state, validated_against=excluded.validated_against,
            failure=excluded.failure, validated_by=excluded.validated_by, validated_at=excluded.validated_at`,
        params: [
          input.tenantId,
          ...key,
          input.state,
          JSON.stringify(input.validatedAgainst),
          input.failure ?? null,
          input.validatedBy,
          input.now.toISOString()
        ]
      },
      {
        sql: `DELETE FROM artifact_validation_dependencies
          WHERE session_id=? AND resource_id=? AND version_ref=?`,
        params: key
      },
      ...[...refs].map((ref): EngineStatement => ({
        sql: `INSERT INTO artifact_validation_dependencies
            (session_id, resource_id, version_ref, to_content_ref) VALUES (?,?,?,?)
            ON CONFLICT (session_id, resource_id, version_ref, to_content_ref) DO NOTHING`,
        params: [...key, ref]
      }))
    ]);
  }

  async getValidation(
    scope: SessionTenantScope,
    sessionId: string,
    resourceId: string,
    versionRef: string
  ): Promise<{
    state: 'unverified' | 'verified' | 'stale' | 'failed';
    validatedAgainst: readonly ValidationSnapshotEntry[];
  } | null> {
    const row = (
      await this.engine.query(
        `SELECT state, validated_against FROM artifact_validations
          WHERE session_id=? AND resource_id=? AND version_ref=? AND tenant_id=?`,
        [sessionId, resourceId, versionRef, scope.tenantId]
      )
    ).rows[0];
    if (!row) return null;
    return {
      state: String(row['state']) as 'unverified' | 'verified' | 'stale' | 'failed',
      validatedAgainst: row['validated_against']
        ? (JSON.parse(String(row['validated_against'])) as ValidationSnapshotEntry[])
        : []
    };
  }

  async staleDependents(
    scope: SessionTenantScope,
    sessionId: string,
    toContentRef: string,
    now: Date
  ): Promise<number> {
    const updated = await this.engine.query(
      `UPDATE artifact_validations SET state='stale', validated_at=?
        WHERE session_id=? AND tenant_id=? AND state='verified'
          AND EXISTS (SELECT 1 FROM artifact_validation_dependencies d
            WHERE d.session_id=artifact_validations.session_id
              AND d.resource_id=artifact_validations.resource_id
              AND d.version_ref=artifact_validations.version_ref
              AND d.to_content_ref=?)`,
      [now.toISOString(), sessionId, scope.tenantId, toContentRef]
    );
    return updated.changes;
  }

  // ---- delivery ---------------------------------------------------------------------------

  async insertManifest(row: {
    manifestId: string;
    tenantId: string;
    sessionId: string;
    items: DeliveryManifest['items'];
    targets: DeliveryManifest['targets'];
    sourceInputSeq?: number | null;
    answeringInputSeq?: number | null;
    now: Date;
  }): Promise<DeliveryManifest> {
    const now = row.now.toISOString();
    await this.engine.query(
      `INSERT INTO session_delivery_manifests
        (id, tenant_id, session_id, items, targets, status, receipts, execution_scope,
         created_at, updated_at, source_input_seq, answering_input_seq)
        VALUES (?,?,?,?,?,'draft',?,?,?,?,?,?)
        ON CONFLICT (id) DO NOTHING`,
      [
        row.manifestId,
        row.tenantId,
        row.sessionId,
        JSON.stringify(row.items),
        JSON.stringify(row.targets),
        '[]',
        this.engine.executionScope,
        now,
        now,
        row.sourceInputSeq ?? null,
        row.answeringInputSeq ?? null
      ]
    );
    const saved = (
      await this.engine.query(
        `SELECT ${MANIFEST_COLUMNS} FROM session_delivery_manifests WHERE id=? AND tenant_id=?`,
        [row.manifestId, row.tenantId]
      )
    ).rows[0];
    if (
      !saved ||
      saved['session_id'] !== row.sessionId ||
      canonicalJson(JSON.parse(String(saved['items']))) !== canonicalJson(row.items) ||
      canonicalJson(JSON.parse(String(saved['targets']))) !== canonicalJson(row.targets)
    )
      throw new Error('manifest_identity_conflict');
    return toManifest(saved);
  }

  async pendingTargets(
    limit: number,
    after?: DeliveryRecoveryCursor
  ): Promise<Array<{ tenantId: string; manifestId: string; targetId: string }>> {
    // The resource store can open before the session store. Until the event
    // table exists no receipt can have been projected; recheck on each poll.
    if (!this.eventLogReady)
      this.eventLogReady = (await this.engine.describe('session_events')).length > 0;
    const query = pendingDeliveryTargetsQuery(
      ownsExecution(this.engine, 'm.execution_scope'),
      limit,
      after,
      this.eventLogReady
    );
    const { rows } = await this.engine.query(query.sql, query.params);
    return rows.map((row) => ({
      tenantId: String(row['tenant_id']),
      manifestId: String(row['id']),
      targetId: String(row['target_id'])
    }));
  }

  async canExecuteManifest(scope: SessionTenantScope, manifestId: string): Promise<boolean> {
    const owned = ownsExecution(this.engine, 'execution_scope');
    const result = await this.engine.query(
      `SELECT 1 AS owned FROM session_delivery_manifests WHERE id=? AND tenant_id=? AND ${owned.sql}`,
      [manifestId, scope.tenantId, ...owned.params]
    );
    return result.rows.length === 1;
  }

  async getManifest(
    scope: SessionTenantScope,
    manifestId: string
  ): Promise<DeliveryManifest | null> {
    const row = (
      await this.engine.query(
        `SELECT ${MANIFEST_COLUMNS} FROM session_delivery_manifests WHERE id=? AND tenant_id=?`,
        [manifestId, scope.tenantId]
      )
    ).rows[0];
    return row ? toManifest(row) : null;
  }

  async setApproval(input: {
    scope: SessionTenantScope;
    manifestId: string;
    approvedBy: string;
    now: Date;
  }): Promise<DeliveryManifest | null> {
    const updated = await this.engine.query(
      `UPDATE session_delivery_manifests SET status='approved', approved_by=?, updated_at=?
        WHERE id=? AND tenant_id=? AND status IN ('draft','pending_approval')
       RETURNING ${MANIFEST_COLUMNS}`,
      [input.approvedBy, input.now.toISOString(), input.manifestId, input.scope.tenantId]
    );
    return updated.rows.length === 1 ? toManifest(updated.rows[0]!) : null;
  }

  async claimTarget(input: {
    scope: SessionTenantScope;
    manifestId: string;
    targetId: string;
  }): Promise<boolean> {
    const owned = ownsExecution(this.engine, 'execution_scope');
    try {
      // The claim row's key decides between racing claimers; the manifest
      // is written first, so every writer of a manifest locks it before its rows.
      await this.engine.transaction([
        {
          sql: `UPDATE session_delivery_manifests SET status='executing', updated_at=?
            WHERE id=? AND tenant_id=? AND ${owned.sql}
              AND NOT EXISTS (SELECT 1 FROM session_delivery_claims c
                WHERE c.manifest_id=? AND c.target_id=?)`,
          params: [
            new Date().toISOString(),
            input.manifestId,
            input.scope.tenantId,
            ...owned.params,
            input.manifestId,
            input.targetId
          ],
          expectRows: 1
        },
        {
          sql: `INSERT INTO session_delivery_claims (manifest_id, target_id) VALUES (?,?)
            ON CONFLICT (manifest_id, target_id) DO NOTHING`,
          params: [input.manifestId, input.targetId],
          expectRows: 1
        }
      ]);
      return true;
    } catch (error) {
      if (expectationFailed(error)) return false;
      throw error;
    }
  }

  async appendReceipt(input: {
    scope: SessionTenantScope;
    manifestId: string;
    receipt: DeliveryManifest['receipts'][number];
    now: Date;
  }): Promise<DeliveryManifest> {
    return this.engine.transact(async (tx) => {
      // Writing the row first holds it against every other writer, those of
      // the previous release included, until the receipt commits.
      const row = (
        await tx.query(
          `UPDATE session_delivery_manifests SET status=status WHERE id=? AND tenant_id=?
           RETURNING ${MANIFEST_COLUMNS}`,
          [input.manifestId, input.scope.tenantId]
        )
      ).rows[0];
      if (!row) throw new Error('manifest_not_found');
      const manifest = toManifest(row);
      const prior = manifest.receipts.find((r) => r.targetId === input.receipt.targetId);
      // One proven receipt stands; only an unknown outcome may be replaced,
      // and an unknown never overwrites a proven one.
      if (prior && (prior.outcome !== 'unknown' || input.receipt.outcome === 'unknown'))
        return manifest;
      const receipts = [
        ...manifest.receipts.filter((r) => r.targetId !== input.receipt.targetId),
        input.receipt
      ];
      const terminal = receipts.length >= manifest.targets.length;
      const anyFailed = receipts.some((r) => r.outcome === 'failed');
      const anyUnknown = receipts.some((r) => r.outcome === 'unknown');
      const status: DeliveryManifest['status'] = !terminal
        ? 'executing'
        : anyFailed
          ? 'failed'
          : anyUnknown
            ? 'partial'
            : 'completed';
      const [updated] = await tx.transaction([
        {
          sql: `UPDATE session_delivery_manifests SET receipts=?, status=?, updated_at=?
            WHERE id=? AND tenant_id=? RETURNING ${MANIFEST_COLUMNS}`,
          params: [
            JSON.stringify(receipts),
            status,
            input.now.toISOString(),
            input.manifestId,
            input.scope.tenantId
          ],
          expectRows: 1
        },
        {
          sql: `INSERT INTO session_delivery_receipts (manifest_id, target_id, outcome) VALUES (?,?,?)
            ON CONFLICT (manifest_id, target_id) DO UPDATE SET outcome=excluded.outcome`,
          params: [input.manifestId, input.receipt.targetId, input.receipt.outcome]
        }
      ]);
      return toManifest(updated!.rows[0]!);
    });
  }
}

const jsonArray = (column: string) =>
  `CASE WHEN json_valid(${column}) AND json_type(${column})='array' THEN ${column} ELSE '[]' END`;
const isoInstant = (column: string) =>
  `strftime('%Y-%m-%dT%H:%M:%fZ', ${column} / 1000.0, 'unixepoch')`;

/** A SQLite host creates this schema when it opens; the Web host's comes from `migrations/`. */
export async function openSqliteSessionResourceStore(
  db: DomainMigrationDatabase & Parameters<typeof sqliteEngine>[0]
): Promise<SqlSessionResourceStore> {
  await applyDomainMigrations(db, 'session-resources', [
    {
      version: 1,
      statements: [
        {
          sql: `CREATE TABLE IF NOT EXISTS session_resource_links (
          id TEXT PRIMARY KEY,
          tenant_id TEXT NOT NULL,
          session_id TEXT NOT NULL,
          relation TEXT NOT NULL,
          resource_id TEXT NOT NULL,
          version_ref TEXT NOT NULL,
          source_ref TEXT NOT NULL,
          audience TEXT NOT NULL,
          source_input_seq INTEGER,
          answering_input_seq INTEGER,
          linked_at INTEGER NOT NULL,
          unlinked_at INTEGER,
          UNIQUE (session_id, relation, resource_id, version_ref, source_ref))`
        },
        {
          sql: `CREATE TABLE IF NOT EXISTS artifact_validations (
          tenant_id TEXT NOT NULL,
          session_id TEXT NOT NULL,
          resource_id TEXT NOT NULL,
          version_ref TEXT NOT NULL,
          state TEXT NOT NULL,
          validated_against TEXT NOT NULL DEFAULT '[]',
          failure TEXT,
          validated_by TEXT NOT NULL,
          validated_at INTEGER NOT NULL,
          PRIMARY KEY (session_id, resource_id, version_ref))`
        },
        {
          sql: `CREATE TABLE IF NOT EXISTS session_delivery_manifests (
          id TEXT PRIMARY KEY,
          tenant_id TEXT NOT NULL,
          session_id TEXT NOT NULL,
          items TEXT NOT NULL,
          targets TEXT NOT NULL,
          status TEXT NOT NULL DEFAULT 'draft',
          receipts TEXT NOT NULL DEFAULT '[]',
          executing_targets TEXT NOT NULL DEFAULT '[]',
          execution_scope TEXT NOT NULL DEFAULT 'local',
          source_input_seq INTEGER,
          answering_input_seq INTEGER,
          approved_by TEXT,
          created_at INTEGER NOT NULL,
          updated_at INTEGER NOT NULL)`
        },
        {
          sql: 'CREATE INDEX IF NOT EXISTS session_resource_links_scope_idx ON session_resource_links(tenant_id,session_id,linked_at)'
        }
      ]
    },
    {
      // Instants become ISO-8601 text; claims, receipt outcomes and validation
      // dependencies become rows; the local service's own manifests carry the
      // unscoped execution scope, which is NULL.
      version: 2,
      statements: [
        {
          sql: `CREATE TABLE session_delivery_claims (
          manifest_id TEXT NOT NULL,
          target_id TEXT NOT NULL,
          PRIMARY KEY (manifest_id, target_id))`
        },
        {
          sql: `INSERT INTO session_delivery_claims (manifest_id, target_id)
          SELECT DISTINCT m.id, t.value FROM session_delivery_manifests m,
            json_each(${jsonArray('m.executing_targets')}) t
          WHERE t.type = 'text'`
        },
        {
          sql: `CREATE TABLE session_delivery_receipts (
          manifest_id TEXT NOT NULL,
          target_id TEXT NOT NULL,
          outcome TEXT NOT NULL,
          PRIMARY KEY (manifest_id, target_id))`
        },
        {
          sql: `INSERT INTO session_delivery_receipts (manifest_id, target_id, outcome)
          SELECT m.id, json_extract(r.value, '$.targetId'), json_extract(r.value, '$.outcome')
          FROM session_delivery_manifests m, json_each(${jsonArray('m.receipts')}) r
          WHERE r.type = 'object'
            AND json_type(r.value, '$.targetId') = 'text'
            AND json_type(r.value, '$.outcome') = 'text'
          ORDER BY m.id, r.key
          ON CONFLICT (manifest_id, target_id) DO UPDATE SET outcome = excluded.outcome`
        },
        {
          sql: `CREATE TABLE artifact_validation_dependencies (
          session_id TEXT NOT NULL,
          resource_id TEXT NOT NULL,
          version_ref TEXT NOT NULL,
          to_content_ref TEXT NOT NULL,
          PRIMARY KEY (session_id, resource_id, version_ref, to_content_ref))`
        },
        {
          sql: `INSERT INTO artifact_validation_dependencies
            (session_id, resource_id, version_ref, to_content_ref)
          SELECT DISTINCT v.session_id, v.resource_id, v.version_ref,
            json_extract(d.value, '$.toContentRef')
          FROM artifact_validations v, json_each(${jsonArray('v.validated_against')}) d
          WHERE d.type = 'object' AND json_type(d.value, '$.toContentRef') = 'text'`
        },
        {
          sql: 'CREATE INDEX artifact_validation_dependencies_ref_idx ON artifact_validation_dependencies(session_id, to_content_ref)'
        },
        {
          sql: `CREATE TABLE session_resource_links_next (
          id TEXT PRIMARY KEY,
          tenant_id TEXT NOT NULL,
          session_id TEXT NOT NULL,
          relation TEXT NOT NULL,
          resource_id TEXT NOT NULL,
          version_ref TEXT NOT NULL,
          source_ref TEXT NOT NULL,
          audience TEXT NOT NULL,
          source_input_seq INTEGER,
          answering_input_seq INTEGER,
          linked_at TEXT NOT NULL,
          unlinked_at TEXT,
          UNIQUE (session_id, relation, resource_id, version_ref, source_ref))`
        },
        {
          sql: `INSERT INTO session_resource_links_next
          SELECT id, tenant_id, session_id, relation, resource_id, version_ref, source_ref, audience,
            source_input_seq, answering_input_seq, ${isoInstant('linked_at')},
            CASE WHEN unlinked_at IS NULL THEN NULL ELSE ${isoInstant('unlinked_at')} END
          FROM session_resource_links`
        },
        { sql: 'DROP TABLE session_resource_links' },
        { sql: 'ALTER TABLE session_resource_links_next RENAME TO session_resource_links' },
        {
          sql: 'CREATE INDEX session_resource_links_scope_idx ON session_resource_links(tenant_id,session_id,linked_at)'
        },
        {
          sql: `CREATE TABLE artifact_validations_next (
          tenant_id TEXT NOT NULL,
          session_id TEXT NOT NULL,
          resource_id TEXT NOT NULL,
          version_ref TEXT NOT NULL,
          state TEXT NOT NULL,
          validated_against TEXT NOT NULL DEFAULT '[]',
          failure TEXT,
          validated_by TEXT NOT NULL,
          validated_at TEXT NOT NULL,
          PRIMARY KEY (session_id, resource_id, version_ref))`
        },
        {
          sql: `INSERT INTO artifact_validations_next
          SELECT tenant_id, session_id, resource_id, version_ref, state, validated_against, failure,
            validated_by, ${isoInstant('validated_at')}
          FROM artifact_validations`
        },
        { sql: 'DROP TABLE artifact_validations' },
        { sql: 'ALTER TABLE artifact_validations_next RENAME TO artifact_validations' },
        {
          sql: `CREATE TABLE session_delivery_manifests_next (
          id TEXT PRIMARY KEY,
          tenant_id TEXT NOT NULL,
          session_id TEXT NOT NULL,
          items TEXT NOT NULL,
          targets TEXT NOT NULL,
          status TEXT NOT NULL DEFAULT 'draft',
          receipts TEXT NOT NULL DEFAULT '[]',
          execution_scope TEXT,
          source_input_seq INTEGER,
          answering_input_seq INTEGER,
          approved_by TEXT,
          created_at TEXT NOT NULL,
          updated_at TEXT NOT NULL)`
        },
        {
          sql: `INSERT INTO session_delivery_manifests_next
          SELECT id, tenant_id, session_id, items, targets, status, receipts,
            CASE WHEN execution_scope = 'local' THEN NULL ELSE execution_scope END,
            source_input_seq, answering_input_seq, approved_by,
            ${isoInstant('created_at')}, ${isoInstant('updated_at')}
          FROM session_delivery_manifests`
        },
        { sql: 'DROP TABLE session_delivery_manifests' },
        { sql: 'ALTER TABLE session_delivery_manifests_next RENAME TO session_delivery_manifests' }
      ],
      rebuild: true
    }
  ]);
  return new SqlSessionResourceStore(sqliteEngine(db));
}
