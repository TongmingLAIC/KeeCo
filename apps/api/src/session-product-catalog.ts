import { assetLocalization, storedBuiltinPackageName } from '@keeco/contracts';
import {
  publicPluginRevision,
  standardInstallationInScope,
  trustedStandardUser,
  type PluginInstallationRecord,
  type StandardPackageSupply,
  type StandardPluginService,
  type StandardRevision
} from '@keeco/plugin-platform';
import { shippedSkillOffers } from '@keeco/plugins/composition/skill-offers';
import { linkeeMemOffer } from '@keeco/plugins/memory/host/offer';
import { monitorPackage } from '@keeco/plugins/monitor';
import { starmapPackage } from '@keeco/plugins/starmap';
import { isHostBundleInstallation, type HostBundle } from './builtin-bundles.js';
import { bundledProductKey } from './bundled-plugin-metadata.js';
import type { CordisPluginDocument } from './cordis-plugin-catalog.js';
import type { LocalResourceView } from './local-resource-directory.js';
import type { SessionCatalogActor } from './session-catalog.js';
import { standardPluginCatalogEntry } from './standard-plugin-catalog-entry.js';

export function personalOnlyBundle(bundle: HostBundle, native: readonly HostBundle[]) {
  return (
    native.some((row) => row.supply.packageKey === bundle.supply.packageKey) &&
    ![
      starmapPackage,
      monitorPackage,
      '@keeco/plugins/permission-control',
      '@keeco/plugins/model-routing'
    ].includes(bundle.supply.packageKey)
  );
}

export interface SessionStandardProduct {
  packageKey: string;
  revision: StandardRevision | StandardPackageSupply;
  entry: ReturnType<typeof standardPluginCatalogEntry>;
  installation?: PluginInstallationRecord;
  bundledKeys?: string[];
}

/** Search only. A visible package never supplies execution pins or a default selection. */
export async function readSessionStandardProducts(
  service:
    | Pick<StandardPluginService, 'listRevisions' | 'listInstallations' | 'isCatalogOwner'>
    | null
    | undefined,
  actor: SessionCatalogActor,
  options: {
    workspaceId: string;
    hostBundles?: readonly HostBundle[] | undefined;
    nativeBundles?: readonly HostBundle[] | undefined;
    localFiles?: LocalResourceView | undefined;
  }
): Promise<SessionStandardProduct[]> {
  if (!service) return [];
  const principal = trustedStandardUser(actor.tenantId, actor.userId);
  const [revisions, installations] = await Promise.all([
    service.listRevisions(principal),
    service.listInstallations(principal)
  ]);
  const files = await options.localFiles?.(actor, true);
  const accountId = actor.authentication?.accountId;
  const personal =
    options.nativeBundles &&
    accountId &&
    (await service.isCatalogOwner(principal, { kind: 'account', id: accountId }));
  const bundles = options.hostBundles ?? [];
  const offers = [
    linkeeMemOffer.agentPlugin,
    ...shippedSkillOffers.map((offer) => offer.agentPlugin),
    ...bundles
      .filter(
        (bundle) =>
          !options.nativeBundles || personal || !personalOnlyBundle(bundle, options.nativeBundles)
      )
      .map((bundle) => bundle.supply)
  ];
  const visible = revisions.filter(
    (row) =>
      storedBuiltinPackageName(row.packageKey) !== '@keeco/plugins/files' &&
      (!files?.has(row.packageId) || files.get(row.packageId)?.state === 'available')
  );
  const byId = new Map(visible.map((row) => [row.packageId, row]));
  const result: SessionStandardProduct[] = [];
  const seen = new Set<string>();
  function add(
    revision: StandardRevision | StandardPackageSupply,
    installation?: PluginInstallationRecord
  ) {
    const packageKey = revision.components.some((part) => part.kind === 'bundle-host')
      ? storedBuiltinPackageName(revision.packageKey)
      : revision.packageKey;
    if (!installation && seen.has(packageKey)) return;
    seen.add(packageKey);
    const shipped = offers.find(
      (offer) => offer.packageKey === packageKey && offer.digest === revision.digest
    );
    const host = bundles.find(
      (bundle) =>
        bundle.supply.packageKey === packageKey &&
        (bundle.supply.digest === revision.digest ||
          (installation &&
            installation.scopeKind !== 'workspace' &&
            isHostBundleInstallation(
              installation.idempotencyKey,
              packageKey,
              installation.scopeKind
            )))
    );
    result.push({
      packageKey,
      revision,
      entry: standardPluginCatalogEntry(revision, bundles, shipped),
      ...(installation ? { installation } : {}),
      ...(host ? { bundledKeys: host.entries.map((entry) => bundledProductKey(entry.id)) } : {})
    });
  }
  for (const { installation } of installations) {
    const revision = byId.get(installation.packageId);
    if (
      !revision ||
      installation.revokedAt ||
      installation.observedState === 'tombstoned' ||
      installation.desiredState === 'uninstalled' ||
      !standardInstallationInScope(installation, principal, options.workspaceId)
    )
      continue;
    add(publicPluginRevision(revision), installation);
  }
  // Installed versions take precedence over a newer, uninstalled catalog head.
  for (const revision of visible) {
    if (/^custom-mcp-[a-f0-9]{40}$/.test(revision.packageKey)) continue;
    add(publicPluginRevision(revision));
  }
  for (const offer of offers) add(offer);
  return result;
}

export function withSessionProductCatalog(
  documents: readonly CordisPluginDocument[],
  products: readonly SessionStandardProduct[]
): CordisPluginDocument[] {
  const result = [...documents];
  for (const { packageKey, revision, entry, installation, bundledKeys } of products) {
    const mcp = revision.components.some((component) => component.kind === 'mcp-server');
    const sessionInstallation = installation && {
      id: installation.id,
      controlVersion: installation.controlVersion,
      scopeKind: installation.scopeKind,
      desiredState: installation.desiredState,
      observedState: installation.observedState
    };
    const index = result.findIndex(
      (doc) =>
        doc.context.admission !== 'platform_service' &&
        (doc.catalogKind === 'mcp') === mcp &&
        ((!installation && doc.product.packageKey === packageKey) ||
          (installation &&
            (doc.sessionInstallation?.id ?? doc.native?.installationId) === installation.id) ||
          (!doc.sessionInstallation &&
            doc.product.sourceNamespace === 'bundled' &&
            bundledKeys?.includes(doc.product.packageKey)) ||
          doc.lifecycle?.packageKey === packageKey)
    );
    if (index >= 0) {
      const doc = result[index]!;
      if (
        sessionInstallation &&
        !doc.native &&
        !doc.sessionInstallation &&
        (sessionInstallation.desiredState === 'disabled' ||
          sessionInstallation.observedState === 'installed_disabled' ||
          doc.context.installation === 'not-installed')
      ) {
        const { admissionReason: _reason, ...context } = doc.context;
        result[index] = {
          ...doc,
          sessionInstallation,
          sessionExecution: undefined,
          context: {
            ...context,
            installation: 'installed',
            admission: 'session_unavailable',
            health: 'unavailable'
          }
        };
      }
      continue;
    }
    const builtin = !!bundledKeys;
    const enterprise = 'owner' in revision && revision.owner.kind === 'enterprise';
    result.push({
      actions: [],
      schemaVersion: 'keeco.plugin.display/v4',
      release: null,
      ...(mcp ? { catalogKind: 'mcp' as const } : {}),
      ...(sessionInstallation ? { sessionInstallation } : {}),
      product: {
        sourceNamespace: builtin ? 'bundled' : (revision.format ?? 'agent-plugins'),
        packageKey,
        ...assetLocalization({ name: entry.name, summary: entry.summary }),
        publisher: entry.publisher ?? '',
        publisherOrigin: builtin ? 'first-party' : 'third-party',
        distributionSource: builtin ? 'bundled' : enterprise ? 'enterprise' : 'community',
        delivery: 'builtin-static',
        sceneTags: [...(entry.tags ?? []), ...entry.components.map((part) => part.name)],
        contracts: []
      },
      context: {
        kind: enterprise ? 'enterprise' : 'public',
        installation: installation ? 'installed' : 'not-installed',
        health: 'unavailable',
        admission: 'session_unavailable'
      }
    });
  }
  return result;
}
