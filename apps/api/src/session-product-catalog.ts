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
import { matchesNativeBinding } from '@keeco/plugins/composition';
import { standardCatalog } from './standard-catalog.js';
import type { HostBundle } from './builtin-bundles.js';
import { bundledProductKey } from './bundled-plugin-metadata.js';
import type { CordisPluginDocument } from './cordis-plugin-catalog.js';
import type { LocalResourceView } from './local-resource-directory.js';
import type { SessionCatalogActor } from './session-catalog.js';
import { catalogHidden, standardPluginCatalogEntry } from './standard-plugin-catalog-entry.js';

export function personalOnlyBundle(bundle: HostBundle) {
  return (bundle.webInstallation ?? 'personal') === 'personal';
}

export interface SessionStandardProduct {
  packageKey: string;
  revision: StandardRevision | StandardPackageSupply;
  entry: ReturnType<typeof standardPluginCatalogEntry>;
  installation?: PluginInstallationRecord;
  bundledKeys?: string[];
  replacedBundledKeys?: string[];
  /** Modules the host has loaded but this account has not installed. */
  uninstalledBundledKeys?: string[];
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
    web?: boolean;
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
    options.web &&
    accountId &&
    (await service.isCatalogOwner(principal, { kind: 'account', id: accountId }));
  const bundles = options.hostBundles ?? [];
  const offers = [
    ...standardCatalog({}).offers.map((offer) => offer.agentPlugin),
    ...shippedSkillOffers.map((offer) => offer.agentPlugin),
    ...bundles
      .filter((bundle) => !options.web || personal || !personalOnlyBundle(bundle))
      .map((bundle) => bundle.supply)
  ];
  const visible = revisions.filter(
    (row) =>
      !catalogHidden(row.packageKey) &&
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
    const host = bundles.find((bundle) => bundle.supply.packageKey === packageKey);
    const keys = host?.entries.map((entry) => bundledProductKey(entry.id));
    const scoped = installation && installation.scopeKind !== 'workspace';
    const native =
      host &&
      (host.supply.digest === revision.digest ||
        (scoped && 'assets' in revision && matchesNativeBinding(host, revision)));
    result.push({
      packageKey,
      revision,
      entry: standardPluginCatalogEntry(revision, bundles, shipped),
      ...(installation ? { installation } : {}),
      ...(keys && native && { bundledKeys: keys }),
      ...(keys && scoped && !native && { replacedBundledKeys: keys }),
      // The Web installs a bundle on its first use, so only a personal host needs this.
      ...(keys && !installation && !options.web && { uninstalledBundledKeys: keys })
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
  const replaced = new Set(products.flatMap((product) => product.replacedBundledKeys ?? []));
  for (const product of products) for (const key of product.bundledKeys ?? []) replaced.delete(key);
  const uninstalled = new Set(products.flatMap((product) => product.uninstalledBundledKeys ?? []));
  const result = documents.flatMap((doc) => {
    if (
      doc.product.sourceNamespace !== 'bundled' ||
      doc.context.admission === 'platform_service' ||
      doc.sessionInstallation ||
      doc.native
    )
      return [doc];
    if (replaced.has(doc.product.packageKey)) return [];
    // A loaded module is not an installation: a Run is offered none of its tools until there is one.
    if (!uninstalled.has(doc.product.packageKey) || doc.context.admissionReason) return [doc];
    return [
      {
        ...doc,
        sessionExecution: undefined,
        context: {
          ...doc.context,
          installation: 'not-installed' as const,
          admission: 'session_unavailable' as const,
          health: 'unavailable' as const
        }
      }
    ];
  });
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
    const builtin = entry.origin === 'builtin';
    const enterprise = 'owner' in revision && revision.owner.kind === 'enterprise';
    const product = (): CordisPluginDocument['product'] => ({
      sourceNamespace: builtin ? 'bundled' : (revision.format ?? 'agent-plugins'),
      packageKey,
      ...assetLocalization({ name: entry.name, summary: entry.summary }),
      publisher: entry.publisher ?? '',
      publisherOrigin: builtin ? 'first-party' : 'third-party',
      distributionSource: builtin ? 'bundled' : enterprise ? 'enterprise' : 'community',
      delivery: 'builtin-static',
      sceneTags: [...(entry.tags ?? []), ...entry.components.map((part) => part.name)],
      contracts: []
    });
    if (index >= 0) {
      if (!builtin && bundledKeys && result[index]!.product.sourceNamespace === 'bundled')
        result[index] = { ...result[index]!, product: product() };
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
    result.push({
      actions: [],
      schemaVersion: 'keeco.plugin.display/v4',
      release: null,
      ...(mcp ? { catalogKind: 'mcp' as const } : {}),
      ...(sessionInstallation ? { sessionInstallation } : {}),
      product: product(),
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
