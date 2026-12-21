import type { CatalogAssetKind } from '@keeco/contracts';
import type { StandardActor, StandardPluginService } from '@keeco/plugin-platform';

type Service = Pick<StandardPluginService, 'installationContext' | 'listInstallations'>;
type Rows = ReturnType<Service['listInstallations']>;
type Component = 'bundle-host' | 'mcp-server';

/** A single search wave. Discovery facts and authorized installations must never mix. */
export class CatalogInstallations {
  private readonly components = new Map<Component, Rows>();
  private pending?: {
    service: Service;
    actor: StandardActor;
    metadataOnly: boolean;
    rows: Rows;
  };

  constructor(private readonly kinds: readonly CatalogAssetKind[]) {}

  async read(service: Service, actor: StandardActor, metadataOnly: boolean, kind: Component) {
    if (!this.kinds.includes(kind === 'bundle-host' ? 'plugin' : 'mcp'))
      throw new Error('catalog_component_out_of_scope');
    const both = this.kinds.includes('plugin') && this.kinds.includes('mcp');
    const method = metadataOnly ? 'installationContext' : 'listInstallations';
    const pending = (this.pending ??= {
      service,
      actor: { ...actor },
      metadataOnly,
      rows: service[method](actor, both ? ['bundle-host', 'mcp-server'] : kind)
    });
    if (
      pending.service !== service ||
      pending.actor.tenantId !== actor.tenantId ||
      pending.actor.subjectId !== actor.subjectId ||
      pending.actor.subjectKind !== actor.subjectKind ||
      pending.metadataOnly !== metadataOnly
    )
      throw new Error('catalog_installation_scope_mismatch');
    if (!both) return pending.rows;
    const existing = this.components.get(kind);
    if (existing) return existing;
    const rows = pending.rows.then(
      (items) => items.filter((row) => row.revision.components.some((c) => c.kind === kind)),
      // One damaged component must not make the other directory undiscoverable.
      () => service[method](actor, kind)
    );
    this.components.set(kind, rows);
    return rows;
  }
}
