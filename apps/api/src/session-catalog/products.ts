import { localizedAssetField, type SessionCatalogItem } from '@keeco/contracts';
import type { CordisPluginDocument } from '../cordis-plugin-catalog.js';
import type { SessionStandardProduct } from '../session-product-catalog.js';
import { labels } from './details.js';
import {
  sessionGrantTargets,
  type CatalogRow,
  type SessionCatalogActor
} from '../session-catalog.js';

export function readyDocument(document: CordisPluginDocument) {
  return (
    document.context.installation === 'installed' &&
    document.context.health === 'available' &&
    document.context.admission === 'session_available' &&
    document.context.configuration !== 'required' &&
    !!document.sessionExecution?.selection.operations.length
  );
}

function pluginStatus(d: CordisPluginDocument): SessionCatalogItem['status'] {
  const installation = d.sessionInstallation ?? d.native;
  if (d.lifecycle?.action === 'install') return 'not-installed';
  if (
    d.lifecycle?.action === 'enable' ||
    installation?.desiredState === 'disabled' ||
    installation?.observedState === 'installed_disabled'
  )
    return 'disabled';
  if (d.context.installation === 'not-installed') return 'not-installed';
  if (d.context.configuration === 'required') return 'setup-required';
  if (
    d.context.admissionReason === 'enterprise_grant_required' &&
    d.context.admission === 'session_unavailable' &&
    d.context.installation === 'installed'
  )
    return 'unauthorized';
  return readyDocument(d) ? 'ready' : 'unavailable';
}

export function productItems(
  actor: SessionCatalogActor,
  documents: readonly CordisPluginDocument[],
  kind: 'plugin' | 'mcp',
  id?: string,
  products?: readonly SessionStandardProduct[]
): CatalogRow[] {
  return documents
    .filter(
      (d) => d.context.admission !== 'platform_service' && (d.catalogKind ?? 'plugin') === kind
    )
    .flatMap((d) => {
      const mcp = kind === 'mcp';
      const status = pluginStatus(d);
      const selected = d.sessionExecution?.selection;
      const installationId =
        (selected && 'installationId' in selected ? selected.installationId : undefined) ??
        d.sessionInstallation?.id ??
        d.native?.installationId;
      if (id && id !== (installationId ?? d.product.packageKey)) return [];
      const revision =
        d.sessionExecution?.version ??
        (selected && 'installationId' in selected ? String(selected.controlVersion) : undefined);
      const item: CatalogRow = {
        kind,
        id: installationId ?? d.product.packageKey,
        name: localizedAssetField(d.product, 'name'),
        description: localizedAssetField(d.product, 'summary'),
        status,
        ...(status === 'unauthorized' && d.context.admissionReason
          ? { admissionReason: d.context.admissionReason }
          : {}),
        url:
          (mcp ? '/market/mcp' : '/market/plugins') +
          '?' +
          new URLSearchParams({
            plugin:
              d.product.sourceNamespace === 'bundled' && d.sessionModule?.name
                ? d.sessionModule.name
                : d.product.packageKey,
            ...(installationId ? { installation: installationId } : {})
          }),
        ...(status === 'ready' && d.sessionExecution
          ? {
              providerKey: d.product.packageKey,
              nativeOperations: d.sessionModule?.capabilities ?? []
            }
          : {}),
        ...(status === 'ready' && revision ? { revision } : {}),
        // Declared tags and the other locale are how people name a product they
        // have not opened yet; the visible name and summary stay zh-CN.
        keywords: [
          ...(d.product.sceneTags ?? []),
          d.product.packageKey,
          localizedAssetField(d.product, 'name', 'en'),
          localizedAssetField(d.product, 'summary', 'en')
        ].filter(Boolean)
      };
      if (id && status !== 'unauthorized') {
        const offers = products?.filter((row) => {
          if (installationId)
            return (
              row.installation?.id === installationId &&
              (!d.sessionInstallation ||
                d.sessionInstallation.controlVersion === row.installation.controlVersion)
            );
          return (
            row.packageKey === d.product.packageKey ||
            (d.product.sourceNamespace === 'bundled' &&
              row.bundledKeys?.includes(d.product.packageKey))
          );
        });
        const offer = offers?.length === 1 ? offers[0] : undefined;
        const version = offer ? offer.revision.originalVersion : d.release?.version;
        const publisher = offer?.entry.publisher || d.product.publisher;
        item.detail = {
          distribution: d.product.distributionSource,
          ...(publisher ? { publisher } : {}),
          ...(version ? { version } : {}),
          tags: labels(d.product.sceneTags),
          permissions: labels([
            ...(d.release?.permissionSummary ?? []),
            ...(offer?.entry.declaredPermissions?.map((permission) => permission.id) ?? [])
          ])
        };
      }
      const grants = actor[sessionGrantTargets];
      const refs = grants?.get(d);
      if (refs) grants?.set(item, refs);
      return [item];
    });
}
