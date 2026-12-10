import {
  StorageEngineError,
  defineTable,
  sqliteEngine,
  type EngineStatement,
  type EngineValue,
  type StorageEngine
} from '@keeco/storage/driver';
import { migratePluginResources } from './plugin-resource-migrations.js';
import type { AppStoreDatabase } from './portable-database.js';
import {
  INSTALLED_RESOURCE_QUERY,
  SOURCE_VERSION_QUERY,
  readSourceVersion,
  sourceRestrictsVersion
} from './source-version-read.js';
import {
  sourceReservation,
  assertSourcePublicationHead,
  validateSource,
  type AppStoreSourceInput,
  type AppStoreSourceRecord,
  type AppStoreSourceReservation
} from './sources.js';
import {
  publicationBinding,
  requiresInfrastructureAdmission,
  validatePublicationEvidence,
  type AppStoreAdmissionDecision
} from './admission.js';
import { isEntityId, newEntityId } from '@keeco/ids';
import {
  appStoreItemInputSchema,
  appStoreItemSchema,
  appStoreKindSchema,
  appStoreOwnerSchema,
  appStoreVersionInputSchema,
  appStoreVersionSchema,
  type AppStoreItem,
  type AppStoreItemInput,
  type AppStoreKind,
  type AppStoreOwner,
  type AppStoreVersion,
  type AppStoreVersionInput
} from '@keeco/contracts';
import { AppStoreError, type AppStoreCatalog } from './catalog.js';

export const catalogItemsTable = defineTable({
  name: 'plugin_resource_items',
  columns: {
    id: { type: 'text', primaryKey: true },
    owner_kind: { type: 'text' },
    owner_id: { type: 'text' },
    kind: { type: 'text' },
    name: { type: 'text' },
    summary: { type: 'text' },
    publisher_name: { type: 'text' },
    visibility: { type: 'text' },
    created_at: { type: 'text' }
  }
});

export const catalogVersionsTable = defineTable({
  name: 'plugin_resource_versions',
  columns: {
    id: { type: 'text', primaryKey: true },
    item_id: { type: 'text' },
    label: { type: 'text' },
    artifact_digest: { type: 'text' },
    manifest_json: { type: 'text' },
    created_at: { type: 'text' },
    published_at: { type: 'text', nullable: true },
    revoked_at: { type: 'text', nullable: true }
  },
  unique: [
    ['item_id', 'label'],
    ['item_id', 'id']
  ]
});

export const catalogItemHeadsTable = defineTable({
  name: 'plugin_resource_item_heads',
  columns: {
    item_id: { type: 'text', primaryKey: true },
    version_id: { type: 'text', nullable: true },
    revision: { type: 'integer' }
  }
});

export const catalogPublicationAdmissionsTable = defineTable({
  name: 'plugin_resource_publication_admissions',
  columns: {
    id: { type: 'text', primaryKey: true },
    item_id: { type: 'text' },
    version_id: { type: 'text' },
    head_revision: { type: 'integer' },
    decision_json: { type: 'text' }
  },
  unique: [['item_id', 'head_revision']]
});

const itemQuery = `SELECT i.*,h.version_id,h.revision FROM plugin_resource_items i
  JOIN plugin_resource_item_heads h ON h.item_id=i.id`;
// Public discovery includes only a published, non-revoked head. Owner drafts
// remain visible for management. Neither visibility condition grants use.
const visibleTo = `((i.owner_kind=? AND i.owner_id=?) OR
  (i.visibility='public' AND EXISTS(SELECT 1 FROM plugin_resource_versions v
   WHERE v.id=h.version_id AND v.item_id=i.id AND v.published_at IS NOT NULL AND v.revoked_at IS NULL)))`;

/** The resource catalog of every host; the host supplies the engine. */
export class SqlAppStoreCatalog implements AppStoreCatalog {
  constructor(private readonly db: StorageEngine) {}

  async findSource(owner: AppStoreOwner, identity: string, key: string, revision: string) {
    validate(appStoreOwnerSchema, owner);
    const row = (
      await this.db.query(
        `SELECT i.*,h.version_id,h.revision,r.version_id AS source_version_id,r.definition_json
        FROM plugin_resource_source_items s
        LEFT JOIN plugin_resource_items i ON i.id=s.item_id
        LEFT JOIN plugin_resource_item_heads h ON h.item_id=i.id
        LEFT JOIN plugin_resource_source_revisions r ON r.item_id=s.item_id AND r.source_revision=?
        WHERE s.owner_kind=? AND s.owner_id=? AND s.source_identity=? AND s.source_key=?`,
        [revision, owner.kind, owner.id, identity, key]
      )
    ).rows[0];
    if (!row) return null;
    if (
      !row['id'] ||
      row['revision'] == null ||
      row['owner_kind'] !== owner.kind ||
      row['owner_id'] !== owner.id
    )
      throw new AppStoreError('app_store_source_drift');
    const item = readItem(row);
    const source = row['source_version_id']
      ? ({
          ...JSON.parse(String(row['definition_json'])),
          itemId: item.id,
          versionId: String(row['source_version_id'])
        } as AppStoreSourceRecord)
      : null;
    if (source) requireId(source.versionId);
    return { item, source };
  }
  async getSourceOwner(itemId: string): Promise<AppStoreOwner | null> {
    requireId(itemId);
    const row = (
      await this.db.query(
        'SELECT owner_kind,owner_id FROM plugin_resource_source_items WHERE item_id=?',
        [itemId]
      )
    ).rows[0];
    return row ? appStoreOwnerSchema.parse({ kind: row['owner_kind'], id: row['owner_id'] }) : null;
  }
  async getSource(
    owner: AppStoreOwner,
    itemId: string,
    versionId: string
  ): Promise<AppStoreSourceRecord | null> {
    validate(appStoreOwnerSchema, owner);
    requireId(itemId);
    requireId(versionId);
    const row = (
      await this.db.query(
        'SELECT r.definition_json,r.item_id,r.version_id FROM plugin_resource_source_revisions r JOIN plugin_resource_source_items s ON s.item_id=r.item_id WHERE s.owner_kind=? AND s.owner_id=? AND r.item_id=? AND r.version_id=?',
        [owner.kind, owner.id, itemId, versionId]
      )
    ).rows[0];
    return row
      ? ({
          ...JSON.parse(String(row['definition_json'])),
          itemId: String(row['item_id']),
          versionId: String(row['version_id'])
        } as AppStoreSourceRecord)
      : null;
  }
  async getSourceVersion(owner: AppStoreOwner, itemId: string, versionId: string) {
    const actor = validate(appStoreOwnerSchema, owner);
    requireId(itemId);
    requireId(versionId);
    const row = (
      await this.db.query(SOURCE_VERSION_QUERY, [actor.kind, actor.id, itemId, versionId])
    ).rows[0];
    const found = readSourceVersion(row);
    if (!found?.item || !found.version) return found;
    return ownedBy(found.item, actor) || !(await this.restrictedBySource(versionId))
      ? found
      : { ...found, version: null };
  }
  async reserveSource(
    owner: AppStoreOwner,
    input: AppStoreSourceInput
  ): Promise<AppStoreSourceReservation> {
    validate(appStoreOwnerSchema, owner);
    validateSource(input);
    return this.db.coordinate('app-store:catalog', async () => {
      const mapped = (
        await this.db.query(
          'SELECT item_id FROM plugin_resource_source_items WHERE owner_kind=? AND owner_id=? AND source_identity=? AND source_key=?',
          [owner.kind, owner.id, input.sourceIdentity, input.sourceKey]
        )
      ).rows[0];
      const itemId = mapped ? String(mapped['item_id']) : null;
      const row = itemId
        ? (
            await this.db.query(
              'SELECT version_id FROM plugin_resource_source_revisions WHERE item_id=? AND source_revision=?',
              [itemId, input.revision]
            )
          ).rows[0]
        : undefined;
      const existing = row ? await this.getSource(owner, itemId!, String(row['version_id'])) : null;
      const item = itemId ? await this.getItem(owner, itemId) : null;
      const headSource = item?.head.versionId
        ? await this.getSource(owner, item.id, item.head.versionId)
        : null;
      const planned = await sourceReservation(this, owner, input, itemId, existing, headSource);
      if (planned.statements.length) await this.write(planned.statements);
      return planned.result;
    });
  }

  async createItem(owner: AppStoreOwner, input: AppStoreItemInput): Promise<AppStoreItem> {
    const actor = validate(appStoreOwnerSchema, owner);
    const data = validate(appStoreItemInputSchema, input);
    const id = newEntityId();
    const createdAt = new Date().toISOString();
    await this.write([
      {
        sql: `INSERT INTO plugin_resource_items
        (id,owner_kind,owner_id,kind,name,summary,publisher_name,visibility,created_at)
        VALUES(?,?,?,?,?,?,?,?,?)`,
        params: [
          id,
          actor.kind,
          actor.id,
          data.kind,
          data.name,
          data.summary,
          data.publisherName,
          data.visibility,
          createdAt
        ]
      },
      {
        sql: 'INSERT INTO plugin_resource_item_heads(item_id,version_id,revision) VALUES(?,NULL,0)',
        params: [id]
      }
    ]);
    return { ...data, id, owner: actor, createdAt, head: { versionId: null, revision: 0 } };
  }

  async getItem(owner: AppStoreOwner, itemId: string): Promise<AppStoreItem | null> {
    const actor = validate(appStoreOwnerSchema, owner);
    requireId(itemId);
    const row = (
      await this.db.query(`${itemQuery} WHERE i.id=? AND ${visibleTo}`, [
        itemId,
        actor.kind,
        actor.id
      ])
    ).rows[0];
    return row ? readItem(row) : null;
  }

  async installedResource(owner: AppStoreOwner, installationId: string) {
    const actor = validate(appStoreOwnerSchema, owner);
    requireId(installationId);
    const row = (
      await this.db.query(INSTALLED_RESOURCE_QUERY, [installationId, actor.kind, actor.id])
    ).rows[0];
    if (!row) return null;
    const effective = jsonText(row['installation_json'], 'effectiveRevisionId');
    const revision = effective
      ? (
          await this.db.query(
            'SELECT plan_id FROM plugin_resource_install_revisions WHERE installation_id=? AND id=?',
            [installationId, effective]
          )
        ).rows[0]
      : undefined;
    const planId = revision?.['plan_id'] ?? row['operation_plan_id'];
    if (planId == null) return null;
    const plan = (
      await this.db.query(
        'SELECT record_json FROM plugin_resource_install_plans WHERE id=? AND owner_kind=? AND owner_id=? AND item_id=?',
        [planId, actor.kind, actor.id, row['id']!]
      )
    ).rows[0];
    const versionId = plan ? jsonText(plan['record_json'], 'versionId') : null;
    if (!versionId) return null;
    const pinned = (
      await this.db.query('SELECT * FROM plugin_resource_versions WHERE id=? AND item_id=?', [
        versionId,
        row['id']!
      ])
    ).rows[0];
    if (!pinned) return null;
    const item = readItem({
      ...row,
      version_id: row['head_version_id'] === pinned['id'] ? pinned['id']! : null
    });
    return { item, version: readVersion(pinned) };
  }

  async listItems(owner: AppStoreOwner, kind?: AppStoreKind): Promise<AppStoreItem[]> {
    const actor = validate(appStoreOwnerSchema, owner);
    if (kind !== undefined) validate(appStoreKindSchema, kind);
    const rows = (
      await this.db.query(
        `${itemQuery} WHERE ${visibleTo}${kind === undefined ? '' : ' AND i.kind=?'} ORDER BY i.name,i.id`,
        [actor.kind, actor.id, ...(kind === undefined ? [] : [kind])]
      )
    ).rows;
    return rows.map(readItem);
  }

  async listVersions(owner: AppStoreOwner, itemId: string): Promise<AppStoreVersion[]> {
    await this.requireOwner(owner, itemId);
    return (
      await this.db.query(
        'SELECT * FROM plugin_resource_versions WHERE item_id=? ORDER BY created_at,id',
        [itemId]
      )
    ).rows.map(readVersion);
  }
  async appendVersion(
    owner: AppStoreOwner,
    itemId: string,
    input: AppStoreVersionInput,
    rejectNative = false
  ): Promise<AppStoreVersion> {
    const data = validate(appStoreVersionInputSchema, input);
    return this.db.coordinate('app-store:catalog', async () => {
      await this.requireOwner(owner, itemId);
      if (rejectNative && (await this.hasNativeProvenance(owner, itemId)))
        throw new AppStoreError('app_store_forbidden');
      const existing = (
        await this.db.query('SELECT * FROM plugin_resource_versions WHERE item_id=? AND label=?', [
          itemId,
          data.label
        ])
      ).rows[0];
      // Zod projects deterministic key order. Arrays retain their original order.
      const manifest = JSON.stringify(data.manifest);
      if (existing) {
        if (
          existing['artifact_digest'] !== data.artifactDigest ||
          existing['manifest_json'] !== manifest
        )
          throw new AppStoreError('app_store_version_conflict');
        return readVersion(existing);
      }
      const version: AppStoreVersion = {
        ...data,
        id: newEntityId(),
        itemId,
        createdAt: new Date().toISOString(),
        revokedAt: null
      };
      await this.write([
        {
          sql: `INSERT INTO plugin_resource_versions(id,item_id,label,artifact_digest,manifest_json,created_at) VALUES(?,?,?,?,?,?)`,
          params: [version.id, itemId, data.label, data.artifactDigest, manifest, version.createdAt]
        }
      ]);
      return version;
    });
  }

  async getVersion(
    owner: AppStoreOwner,
    itemId: string,
    versionId: string
  ): Promise<AppStoreVersion | null> {
    const actor = validate(appStoreOwnerSchema, owner);
    requireId(itemId);
    requireId(versionId);
    const row = (
      await this.db.query(
        `SELECT v.*,i.owner_kind,i.owner_id FROM plugin_resource_versions v
      JOIN plugin_resource_items i ON i.id=v.item_id JOIN plugin_resource_item_heads h ON h.item_id=i.id
      WHERE v.item_id=? AND v.id=? AND
      ((i.owner_kind=? AND i.owner_id=?) OR
       (i.visibility='public' AND v.published_at IS NOT NULL AND v.revoked_at IS NULL
        AND EXISTS(SELECT 1 FROM plugin_resource_versions current WHERE current.id=h.version_id
          AND current.published_at IS NOT NULL AND current.revoked_at IS NULL)))`,
        [itemId, versionId, actor.kind, actor.id]
      )
    ).rows[0];
    if (!row) return null;
    const owned = row['owner_kind'] === actor.kind && row['owner_id'] === actor.id;
    return owned || !(await this.restrictedBySource(versionId)) ? readVersion(row) : null;
  }

  async isVersionPublished(
    owner: AppStoreOwner,
    itemId: string,
    versionId: string
  ): Promise<boolean> {
    if (!(await this.getVersion(owner, itemId, versionId))) return false;
    const row = (
      await this.db.query(
        'SELECT id FROM plugin_resource_versions WHERE item_id=? AND id=? AND published_at IS NOT NULL AND revoked_at IS NULL',
        [itemId, versionId]
      )
    ).rows[0];
    return row !== undefined;
  }

  async hasNativeProvenance(owner: AppStoreOwner, itemId: string): Promise<boolean> {
    await this.requireOwner(owner, itemId);
    const mappings = (
      await this.db.query(
        'SELECT definition_json FROM plugin_resource_source_revisions WHERE item_id=?',
        [itemId]
      )
    ).rows;
    if (
      mappings.some((row) => JSON.parse(String(row['definition_json'])).sourceClass === undefined)
    )
      return true;
    const rows = (
      await this.db.query(
        'SELECT decision_json FROM plugin_resource_publication_admissions WHERE item_id=?',
        [itemId]
      )
    ).rows;
    return rows.some(
      (row) =>
        (JSON.parse(String(row['decision_json'])) as AppStoreAdmissionDecision).evidence.source ===
        'native-infrastructure'
    );
  }
  async publishAdmitted(
    owner: AppStoreOwner,
    itemId: string,
    versionId: string,
    expectedRevision: number,
    decision: AppStoreAdmissionDecision,
    rejectNative = false
  ): Promise<AppStoreItem> {
    return this.publish(owner, itemId, versionId, expectedRevision, decision, rejectNative);
  }
  async getAdmission(
    owner: AppStoreOwner,
    itemId: string,
    revision: number
  ): Promise<AppStoreAdmissionDecision | null> {
    await this.requireOwner(owner, itemId);
    const row = (
      await this.db.query(
        'SELECT decision_json FROM plugin_resource_publication_admissions WHERE item_id=? AND head_revision=?',
        [itemId, revision]
      )
    ).rows[0];
    return row ? (JSON.parse(String(row['decision_json'])) as AppStoreAdmissionDecision) : null;
  }

  async publish(
    owner: AppStoreOwner,
    itemId: string,
    versionId: string,
    expectedRevision: number,
    decision?: AppStoreAdmissionDecision,
    rejectNative = false
  ): Promise<AppStoreItem> {
    return this.db.coordinate('app-store:catalog', async () => {
      const item = await this.requireOwner(owner, itemId);
      if (rejectNative && (await this.hasNativeProvenance(owner, itemId)))
        throw new AppStoreError('app_store_forbidden');
      requireRevision(item, expectedRevision);
      const version = await this.requireVersion(owner, itemId, versionId);
      if (version.revokedAt !== null) throw new AppStoreError('app_store_version_revoked');
      if (decision) {
        const binding = await publicationBinding(this, owner, itemId, versionId);
        validatePublicationEvidence(
          decision.evidence,
          binding,
          new Date(),
          requiresInfrastructureAdmission(version.manifest)
        );
      }
      const source = await this.getSource(owner, itemId, versionId);
      if (source) assertSourcePublicationHead(source, item.head);
      const presentation =
        source?.sourceClass === 'developer-tool' || source?.sourceClass === 'external'
          ? source.item
          : null;
      if (presentation && (!decision || decision.evidence.source !== source?.sourceClass))
        throw new AppStoreError('app_store_admission_denied');
      // Scope and presentation change only with accepted proof/head.
      await this.write([
        ...(presentation
          ? [
              {
                sql: 'UPDATE plugin_resource_items SET name=?,summary=?,publisher_name=?,visibility=? WHERE id=?',
                params: [
                  presentation.name,
                  presentation.summary,
                  presentation.publisherName,
                  presentation.visibility,
                  itemId
                ]
              }
            ]
          : []),
        ...(decision
          ? [
              {
                sql: 'SELECT 1 WHERE CAST(? AS TEXT) > CAST(? AS TEXT)',
                params: [
                  new Date(decision.evidence.expiresAt).toISOString(),
                  new Date().toISOString()
                ],
                expectRows: 1
              }
            ]
          : []),
        ...(decision
          ? decision.evidence.binding.graph
              .filter((n) => n.itemId !== itemId)
              .map((n) => ({
                sql: `SELECT v.id FROM plugin_resource_versions v JOIN plugin_resource_item_heads h ON h.item_id=v.item_id JOIN plugin_resource_versions current ON current.id=h.version_id WHERE v.item_id=? AND v.id=? AND v.published_at IS NOT NULL AND v.revoked_at IS NULL AND current.revoked_at IS NULL AND current.published_at IS NOT NULL`,
                params: [n.itemId, n.versionId],
                expectRows: 1
              }))
          : []),
        {
          sql: `UPDATE plugin_resource_item_heads SET version_id=?,revision=revision+1 WHERE item_id=? AND revision=? RETURNING item_id`,
          params: [versionId, itemId, expectedRevision],
          expectRows: 1
        },
        {
          sql: 'UPDATE plugin_resource_versions SET published_at=COALESCE(published_at,?) WHERE item_id=? AND id=? AND revoked_at IS NULL RETURNING id',
          params: [new Date().toISOString(), itemId, versionId],
          expectRows: 1
        },
        ...(decision
          ? [
              {
                sql: 'INSERT INTO plugin_resource_publication_admissions(id,item_id,version_id,head_revision,decision_json) VALUES(?,?,?,?,?)',
                params: [
                  decision.id,
                  itemId,
                  versionId,
                  expectedRevision + 1,
                  JSON.stringify(decision)
                ]
              }
            ]
          : [])
      ]);
      return {
        ...item,
        ...(presentation ?? {}),
        head: { versionId, revision: expectedRevision + 1 }
      };
    });
  }

  async withdraw(
    owner: AppStoreOwner,
    itemId: string,
    expectedRevision: number,
    rejectNative = false
  ): Promise<AppStoreItem> {
    return this.db.coordinate('app-store:catalog', async () => {
      const item = await this.requireOwner(owner, itemId);
      if (rejectNative && (await this.hasNativeProvenance(owner, itemId)))
        throw new AppStoreError('app_store_forbidden');
      requireRevision(item, expectedRevision);
      await this.write([
        {
          sql: 'UPDATE plugin_resource_item_heads SET version_id=NULL,revision=revision+1 WHERE item_id=? AND revision=? RETURNING item_id',
          params: [itemId, expectedRevision],
          expectRows: 1
        }
      ]);
      return { ...item, head: { versionId: null, revision: expectedRevision + 1 } };
    });
  }

  async revokeVersion(
    owner: AppStoreOwner,
    itemId: string,
    versionId: string,
    expectedRevision: number,
    rejectNative = false
  ): Promise<AppStoreItem> {
    return this.db.coordinate('app-store:catalog', async () => {
      const item = await this.requireOwner(owner, itemId);
      if (rejectNative && (await this.hasNativeProvenance(owner, itemId)))
        throw new AppStoreError('app_store_forbidden');
      requireRevision(item, expectedRevision);
      await this.requireVersion(owner, itemId, versionId);
      const nextVersion = item.head.versionId === versionId ? null : item.head.versionId;
      await this.write([
        {
          sql: 'UPDATE plugin_resource_item_heads SET version_id=?,revision=revision+1 WHERE item_id=? AND revision=? RETURNING item_id',
          params: [nextVersion, itemId, expectedRevision],
          expectRows: 1
        },
        {
          sql: 'UPDATE plugin_resource_versions SET revoked_at=COALESCE(revoked_at,?) WHERE item_id=? AND id=? RETURNING id',
          params: [new Date().toISOString(), itemId, versionId],
          expectRows: 1
        }
      ]);
      return { ...item, head: { versionId: nextVersion, revision: expectedRevision + 1 } };
    });
  }

  /** A source that is not public keeps its version from every reader but the owner. */
  private async restrictedBySource(versionId: string): Promise<boolean> {
    const { rows } = await this.db.query(
      'SELECT definition_json FROM plugin_resource_source_revisions WHERE version_id=?',
      [versionId]
    );
    return rows.some((row) => sourceRestrictsVersion(row['definition_json']));
  }

  /** Only a failed write predicate is a domain conflict. */
  private async write(statements: EngineStatement[]): Promise<void> {
    try {
      await this.db.transaction(statements);
    } catch (error) {
      if (error instanceof StorageEngineError && error.code === 'engine_expectation_failed')
        throw new AppStoreError('app_store_revision_conflict');
      throw error;
    }
  }

  private async requireOwner(owner: AppStoreOwner, itemId: string): Promise<AppStoreItem> {
    const actor = validate(appStoreOwnerSchema, owner);
    requireId(itemId);
    const row = (
      await this.db.query(`${itemQuery} WHERE i.id=? AND i.owner_kind=? AND i.owner_id=?`, [
        itemId,
        actor.kind,
        actor.id
      ])
    ).rows[0];
    if (!row) throw new AppStoreError('app_store_not_found');
    return readItem(row);
  }

  private async requireVersion(
    owner: AppStoreOwner,
    itemId: string,
    versionId: string
  ): Promise<AppStoreVersion> {
    const version = await this.getVersion(owner, itemId, versionId);
    if (!version) throw new AppStoreError('app_store_not_found');
    return version;
  }
}

function validate<T>(schema: { parse(input: unknown): T }, input: unknown): T {
  try {
    return schema.parse(input);
  } catch {
    throw new AppStoreError('app_store_invalid');
  }
}

function ownedBy(item: AppStoreItem, owner: AppStoreOwner): boolean {
  return item.owner.kind === owner.kind && item.owner.id === owner.id;
}

function jsonText(json: EngineValue | undefined, key: string): string | null {
  const value = (JSON.parse(String(json)) as Record<string, unknown>)[key];
  return typeof value === 'string' ? value : null;
}

function requireId(id: string): void {
  if (!isEntityId(id)) throw new AppStoreError('app_store_invalid');
}

function requireRevision(item: AppStoreItem, revision: number): void {
  if (!Number.isSafeInteger(revision) || revision < 0) throw new AppStoreError('app_store_invalid');
  if (item.head.revision !== revision) throw new AppStoreError('app_store_revision_conflict');
}

function readItem(row: Record<string, EngineValue>): AppStoreItem {
  return appStoreItemSchema.parse({
    id: row['id'],
    kind: row['kind'],
    name: row['name'],
    summary: row['summary'],
    publisherName: row['publisher_name'],
    visibility: row['visibility'],
    owner: { kind: row['owner_kind'], id: row['owner_id'] },
    createdAt: row['created_at'],
    head: { versionId: row['version_id'], revision: row['revision'] }
  });
}

function readVersion(row: Record<string, EngineValue>): AppStoreVersion {
  return appStoreVersionSchema.parse({
    id: row['id'],
    itemId: row['item_id'],
    label: row['label'],
    artifactDigest: row['artifact_digest'],
    manifest: JSON.parse(String(row['manifest_json'])),
    createdAt: row['created_at'],
    revokedAt: row['revoked_at']
  });
}

/** A SQLite host creates its resource schema when it opens; the Web host's comes from `migrations/`. */
export async function openSqliteAppStoreCatalog(db: AppStoreDatabase): Promise<SqlAppStoreCatalog> {
  await migratePluginResources(db);
  return new SqlAppStoreCatalog(sqliteEngine(db));
}
