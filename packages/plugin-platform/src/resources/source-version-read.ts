import { appStoreItemSchema, appStoreVersionSchema } from '@keeco/contracts';
import type { AppStoreSourceVersion } from './catalog.js';

const OWNED = '(i.owner_kind=s.owner_kind AND i.owner_id=s.owner_id)';

/**
 * A single statement keeps source, item and historical version facts coherent.
 * Missing visible item/version records remain distinct from a missing source.
 * A reader that does not own the item also applies `sourceRestrictsVersion`.
 */
export const SOURCE_VERSION_QUERY = `SELECT r.definition_json,r.item_id AS source_item_id,r.version_id AS source_version_id,
    i.id AS item_id,i.kind,i.name,i.summary,i.publisher_name,i.visibility,i.owner_kind,i.owner_id,
    i.created_at AS item_created_at,h.version_id AS head_version_id,h.revision AS head_revision,
    v.id AS version_id,v.item_id AS version_item_id,v.label,v.artifact_digest,v.manifest_json,
    v.created_at AS version_created_at,v.revoked_at
    FROM plugin_resource_source_revisions r JOIN plugin_resource_source_items s ON s.item_id=r.item_id
    LEFT JOIN plugin_resource_items i ON i.id=r.item_id AND (${OWNED} OR
      (i.visibility='public' AND EXISTS(SELECT 1 FROM plugin_resource_item_heads head
        JOIN plugin_resource_versions current ON current.id=head.version_id AND current.item_id=i.id
        WHERE head.item_id=i.id AND current.published_at IS NOT NULL AND current.revoked_at IS NULL)))
    LEFT JOIN plugin_resource_item_heads h ON h.item_id=i.id
    LEFT JOIN plugin_resource_versions v ON v.id=r.version_id AND v.item_id=i.id AND h.item_id IS NOT NULL AND
      (${OWNED} OR (i.visibility='public' AND v.published_at IS NOT NULL AND v.revoked_at IS NULL
        AND EXISTS(SELECT 1 FROM plugin_resource_versions current WHERE current.id=h.version_id
          AND current.published_at IS NOT NULL AND current.revoked_at IS NULL)))
    WHERE s.owner_kind=? AND s.owner_id=? AND r.item_id=? AND r.version_id=?`;

/** Whether a source revision's stored definition keeps its version from public readers. */
export function sourceRestrictsVersion(definitionJson: unknown): boolean {
  const definition = JSON.parse(String(definitionJson)) as { item?: { visibility?: unknown } };
  const visibility = definition.item?.visibility;
  return visibility !== undefined && visibility !== null && visibility !== 'public';
}

export function readSourceVersion(
  row: Record<string, unknown> | undefined
): AppStoreSourceVersion | null {
  if (!row) return null;
  return {
    source: {
      ...JSON.parse(String(row['definition_json'])),
      itemId: String(row['source_item_id']),
      versionId: String(row['source_version_id'])
    },
    item:
      row['item_id'] != null && row['head_revision'] != null
        ? appStoreItemSchema.parse({
            id: row['item_id'],
            kind: row['kind'],
            name: row['name'],
            summary: row['summary'],
            publisherName: row['publisher_name'],
            visibility: row['visibility'],
            owner: { kind: row['owner_kind'], id: row['owner_id'] },
            createdAt: row['item_created_at'],
            head: { versionId: row['head_version_id'], revision: row['head_revision'] }
          })
        : null,
    version:
      row['version_id'] != null
        ? appStoreVersionSchema.parse({
            id: row['version_id'],
            itemId: row['version_item_id'],
            label: row['label'],
            artifactDigest: row['artifact_digest'],
            manifest: JSON.parse(String(row['manifest_json'])),
            createdAt: row['version_created_at'],
            revokedAt: row['revoked_at']
          })
        : null
  };
}

/**
 * The installation with its resource, head, stored record and operation plan.
 * The caller follows the record's effective revision to the pinned version, or
 * the operation's candidate on a first install; a later draft is never a match.
 */
export const INSTALLED_RESOURCE_QUERY = `SELECT i.*, h.revision, h.version_id AS head_version_id,
      ins.record_json AS installation_json, o.plan_id AS operation_plan_id
    FROM plugin_resource_installations ins
    JOIN plugin_resource_items i ON i.id=ins.item_id
    JOIN plugin_resource_item_heads h ON h.item_id=i.id
    JOIN plugin_resource_install_operations o ON o.id=ins.operation_id AND o.installation_id=ins.id
    WHERE ins.id=? AND ins.owner_kind=? AND ins.owner_id=? AND i.kind IN ('skill','agent')`;
