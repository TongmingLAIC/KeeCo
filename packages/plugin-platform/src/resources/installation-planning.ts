import { sha256Hex } from '@keeco/contracts/sha256';
import { isEntityId } from '@keeco/ids';
import {
  appStoreInstallationSchema,
  appStoreManifestSchema,
  appStoreKindSchema,
  type AppStoreConfigurationGraphInput,
  type AppStoreOwner,
  type AppStorePlan,
  type AppStorePlanInput
} from '@keeco/contracts';
import type { EngineStatement, StorageEngine } from '@keeco/storage/driver';
import { AppStoreError } from './catalog.js';
import { sourceRestrictsVersion } from './source-version-read.js';
import {
  resolveInstallationGraph,
  resolveConfigurationGraph,
  installationPlanNode,
  type InstallationDeclaration
} from './installation-graph.js';

type GraphNode = AppStorePlan['graph'][number];

/** The nodes an effective revision retains, and the rows that prove it. */
interface Retention {
  nodes: Set<string>;
  witnesses: EngineStatement[];
}

const expectRow = (sql: string, params: (string | number | null)[]): EngineStatement => ({
  sql,
  params,
  expectRows: 1
});

function bindingKey(itemId: string, versionId: string): string {
  return `${itemId}:${versionId}`;
}

export function validate<T>(schema: { parse(input: unknown): T }, input: unknown): T {
  try {
    return schema.parse(input);
  } catch {
    throw new AppStoreError('app_store_invalid');
  }
}
export function requireId(id: string): void {
  if (!isEntityId(id)) throw new AppStoreError('app_store_invalid');
}
export function digest(value: unknown): string {
  return `sha256:${sha256Hex(JSON.stringify(canonical(value)))}`;
}
function canonical(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(canonical);
  if (value && typeof value === 'object')
    return Object.fromEntries(
      Object.entries(value)
        .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
        .map(([key, entry]) => [key, canonical(entry)])
    );
  return value;
}

/** Read only immutable declarations; credential references are never resolved here. */
export class InstallationPlanning {
  constructor(private readonly db: StorageEngine) {}

  async graph(owner: AppStoreOwner, input: AppStorePlanInput): Promise<GraphNode[]> {
    const retained = await this.retention(
      owner,
      input.itemId,
      input.installationId ?? null,
      'id' in input && typeof input.id === 'string' ? input.id : null
    );
    return resolveInstallationGraph(input, async (itemId, versionId) =>
      installationPlanNode(
        await this.version(
          owner,
          itemId,
          versionId,
          !retained.nodes.has(bindingKey(itemId, versionId))
        )
      )
    );
  }

  async configurationGraph(owner: AppStoreOwner, input: AppStoreConfigurationGraphInput) {
    const retained = await this.retention(owner, input.itemId, input.installationId ?? null, null);
    return resolveConfigurationGraph(input, (itemId, versionId) =>
      this.version(owner, itemId, versionId, !retained.nodes.has(bindingKey(itemId, versionId)))
    );
  }

  async revalidate(plan: AppStorePlan): Promise<void> {
    const graph = await this.graph(plan.owner, plan);
    if (digest(graph) !== digest(plan.graph)) throw new AppStoreError('app_store_version_conflict');
  }

  async revalidateEffective(plan: AppStorePlan): Promise<void> {
    // An admitted installation retains its immutable graph independently of market
    // visibility/head. Explicit version revocation still fences every consumption.
    const graph = await resolveInstallationGraph(plan, async (itemId, versionId) => {
      const row = (
        await this.db.query(
          'SELECT artifact_digest,manifest_json,revoked_at FROM plugin_resource_versions WHERE item_id=? AND id=?',
          [itemId, versionId]
        )
      ).rows[0];
      if (!row || row['revoked_at'] !== null) throw new AppStoreError('app_store_version_revoked');
      return {
        itemId,
        versionId,
        artifactDigest: String(row['artifact_digest']),
        manifest: appStoreManifestSchema.parse(JSON.parse(String(row['manifest_json']))),
        settings: {}
      };
    });
    if (digest(graph) !== digest(plan.graph)) throw new AppStoreError('app_store_version_conflict');
  }

  /** Every selected version is published, unrevoked and still readable by the plan's owner. */
  async admissible(plan: AppStorePlan): Promise<boolean> {
    for (const node of plan.graph) {
      const row = (
        await this.db.query(
          `SELECT i.owner_kind,i.owner_id,i.visibility FROM plugin_resource_versions v
            JOIN plugin_resource_items i ON i.id=v.item_id
            WHERE v.id=? AND v.published_at IS NOT NULL AND v.revoked_at IS NULL`,
          [node.versionId]
        )
      ).rows[0];
      if (!row) return false;
      const owns = row['owner_kind'] === plan.owner.kind && row['owner_id'] === plan.owner.id;
      if (!owns && (row['visibility'] !== 'public' || (await this.restricted(node.versionId))))
        return false;
    }
    return true;
  }

  async requiresPublishedHead(
    owner: AppStoreOwner,
    itemId: string,
    graph: GraphNode[],
    installationId: string | null
  ): Promise<boolean> {
    const retained = await this.retention(owner, itemId, installationId, null);
    return graph.some((node) => !retained.nodes.has(bindingKey(node.itemId, node.versionId)));
  }

  /**
   * Predicates run again inside the write transaction, even with owner coordination.
   * What is decided here from stored JSON is bound to the rows it was read from.
   */
  async guards(
    plan: AppStorePlan,
    retained?: { installationId: string; revisionId: string }
  ): Promise<EngineStatement[]> {
    const restricted = new Map<string, number>();
    for (const node of plan.graph)
      restricted.set(node.versionId, (await this.restricted(node.versionId)) ? 1 : 0);
    // A previously admitted execution retains its own immutable graph even
    // after this same installation selects a newer graph. Other instances and
    // pending plans cannot supply this proof.
    if (retained) {
      const stored = (
        await this.db.query('SELECT record_json FROM plugin_resource_install_plans WHERE id=?', [
          plan.id
        ])
      ).rows[0];
      const selected = stored ? graphKeys(stored['record_json']) : new Set<string>();
      if (
        !stored ||
        plan.graph.some((node) => !selected.has(bindingKey(node.itemId, node.versionId)))
      )
        throw new AppStoreError('app_store_revision_conflict');
      return [
        expectRow(
          'SELECT id FROM plugin_resource_install_revisions WHERE id=? AND installation_id=? AND plan_id=?',
          [retained.revisionId, retained.installationId, plan.id]
        ),
        expectRow('SELECT id FROM plugin_resource_install_plans WHERE id=? AND record_json=?', [
          plan.id,
          String(stored['record_json'])
        ]),
        ...plan.graph.map((node) =>
          expectRow(
            `SELECT v.id FROM plugin_resource_versions v JOIN plugin_resource_items i ON i.id=v.item_id
          WHERE v.item_id=? AND v.id=? AND v.published_at IS NOT NULL AND v.revoked_at IS NULL
          AND v.artifact_digest=? AND v.manifest_json=?
          AND ((i.owner_kind=? AND i.owner_id=?) OR (i.visibility='public' AND CAST(? AS INTEGER)=0))`,
            [
              node.itemId,
              node.versionId,
              node.artifactDigest,
              JSON.stringify(node.manifest),
              plan.owner.kind,
              plan.owner.id,
              restricted.get(node.versionId)!
            ]
          )
        )
      ];
    }
    const retention = await this.retention(plan.owner, plan.itemId, plan.installationId, plan.id);
    return [
      ...retention.witnesses,
      ...plan.graph.map((node) =>
        expectRow(
          `SELECT v.id FROM plugin_resource_versions v JOIN plugin_resource_items i ON i.id=v.item_id
        JOIN plugin_resource_item_heads h ON h.item_id=i.id
        WHERE v.item_id=? AND v.id=? AND v.published_at IS NOT NULL AND v.revoked_at IS NULL
        AND v.artifact_digest=? AND v.manifest_json=?
        AND ((i.owner_kind=? AND i.owner_id=?) OR (i.visibility='public' AND CAST(? AS INTEGER)=0 AND
          (CAST(? AS INTEGER)=1 OR EXISTS(SELECT 1 FROM plugin_resource_versions head WHERE head.id=h.version_id
            AND head.published_at IS NOT NULL AND head.revoked_at IS NULL))))`,
          [
            node.itemId,
            node.versionId,
            node.artifactDigest,
            JSON.stringify(node.manifest),
            plan.owner.kind,
            plan.owner.id,
            restricted.get(node.versionId)!,
            retention.nodes.has(bindingKey(node.itemId, node.versionId)) ? 1 : 0
          ]
        )
      )
    ];
  }

  /**
   * Only the same installation's actual effective revision conveys retention.
   * Pending/failed intent and historical revisions do not contribute nodes.
   */
  private async retention(
    owner: AppStoreOwner,
    itemId: string,
    installationId: string | null,
    planId: string | null
  ): Promise<Retention> {
    const retention: Retention = { nodes: new Set(), witnesses: [] };
    const bindings = (
      await this.db.query(
        'SELECT record_json FROM plugin_resource_installations WHERE owner_kind=? AND owner_id=? AND item_id=? ORDER BY id',
        [owner.kind, owner.id, itemId]
      )
    ).rows;
    for (const stored of bindings) {
      const binding = appStoreInstallationSchema.parse(JSON.parse(String(stored['record_json'])));
      if (binding.desiredState === 'uninstalled' || !binding.effectiveRevisionId) continue;
      const effective = (
        await this.db.query(
          'SELECT plan_id FROM plugin_resource_install_revisions WHERE id=? AND installation_id=?',
          [binding.effectiveRevisionId, binding.id]
        )
      ).rows[0];
      if (!effective) continue;
      const sourceId = String(effective['plan_id']);
      if (binding.id !== installationId && sourceId !== planId) continue;
      const source = (
        await this.db.query(
          'SELECT record_json FROM plugin_resource_install_plans WHERE id=? AND owner_kind=? AND owner_id=? AND item_id=?',
          [sourceId, owner.kind, owner.id, itemId]
        )
      ).rows[0];
      if (!source) continue;
      for (const key of graphKeys(source['record_json'])) retention.nodes.add(key);
      retention.witnesses.push(
        expectRow(
          'SELECT id FROM plugin_resource_installations WHERE id=? AND owner_kind=? AND owner_id=? AND item_id=? AND record_json=?',
          [binding.id, owner.kind, owner.id, itemId, String(stored['record_json'])]
        ),
        expectRow(
          'SELECT id FROM plugin_resource_install_revisions WHERE id=? AND installation_id=? AND plan_id=?',
          [binding.effectiveRevisionId, binding.id, sourceId]
        ),
        expectRow(
          'SELECT id FROM plugin_resource_install_plans WHERE id=? AND owner_kind=? AND owner_id=? AND item_id=? AND record_json=?',
          [sourceId, owner.kind, owner.id, itemId, String(source['record_json'])]
        )
      );
    }
    return retention;
  }

  /** A source that is not public keeps its version from every reader but the owner. */
  private async restricted(versionId: string): Promise<boolean> {
    const { rows } = await this.db.query(
      'SELECT definition_json FROM plugin_resource_source_revisions WHERE version_id=?',
      [versionId]
    );
    return rows.some((source) => sourceRestrictsVersion(source['definition_json']));
  }

  private async version(
    owner: AppStoreOwner,
    itemId: string,
    versionId: string,
    requiresPublishedHead: boolean
  ): Promise<InstallationDeclaration> {
    const row = (
      await this.db.query(
        `SELECT v.artifact_digest,v.manifest_json,v.published_at,v.revoked_at,
      i.name AS item_name,i.kind AS item_kind,i.owner_kind,i.owner_id,i.visibility,
      head.published_at AS head_published,head.revoked_at AS head_revoked
      FROM plugin_resource_versions v JOIN plugin_resource_items i ON i.id=v.item_id
      JOIN plugin_resource_item_heads h ON h.item_id=i.id LEFT JOIN plugin_resource_versions head ON head.id=h.version_id
      WHERE v.item_id=? AND v.id=?`,
        [itemId, versionId]
      )
    ).rows[0];
    if (!row) throw new AppStoreError('app_store_not_found');
    const owns = row['owner_kind'] === owner.kind && row['owner_id'] === owner.id;
    if (!owns && (row['visibility'] !== 'public' || (await this.restricted(versionId))))
      throw new AppStoreError('app_store_not_found');
    if (row['revoked_at'] !== null) throw new AppStoreError('app_store_version_revoked');
    if (row['published_at'] === null) throw new AppStoreError('app_store_unpublished');
    if (
      !owns &&
      requiresPublishedHead &&
      (row['head_published'] == null || row['head_revoked'] !== null)
    )
      throw new AppStoreError('app_store_not_found');
    return {
      itemId,
      versionId,
      artifactDigest: String(row['artifact_digest']),
      manifest: appStoreManifestSchema.parse(JSON.parse(String(row['manifest_json']))),
      name: String(row['item_name']),
      kind: appStoreKindSchema.parse(row['item_kind'])
    };
  }
}

function graphKeys(planJson: unknown): Set<string> {
  const plan = JSON.parse(String(planJson)) as {
    graph?: { itemId?: unknown; versionId?: unknown }[];
  };
  return new Set(
    (plan.graph ?? []).map((node) => bindingKey(String(node.itemId), String(node.versionId)))
  );
}
