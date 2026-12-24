import type { QueryClient } from '@tanstack/react-query';
import { apiCommand } from '@keeco/shared/api/client';
import { ApiError } from '@keeco/shared/api/errors';
import { createClientIdempotencyKey } from '@keeco/shared/api/idempotency';
import { i18n } from '@keeco/shared/i18n';
import { standardPluginFailure } from '../plugins/catalog/standardFailure';
import { canTogglePlugin, setPluginEnabled } from './pluginEnablement';
import { refreshPluginInstallations, replacePluginInstallation } from './pluginInstallationActions';
import { localText, type BuiltinOffer, type PluginPackage } from './pluginLibraryPresentation';
import { loadStandardPluginPackages } from './standardPluginPackages';

type Catalog = Awaited<ReturnType<typeof loadStandardPluginPackages>>;
type Row = NonNullable<Catalog['installations']>[number];

export type PluginLifecycleTarget = { catalogId: string } | { providerId: string };

export type PluginLifecycle = {
  kind: 'ready' | 'install' | 'enable' | 'upgrade' | 'unavailable';
  title: string;
  packageKey: string;
  version?: string;
  installedVersion?: string;
  reason?: string;
  target: PluginLifecycleTarget;
  key: string;
  digest: string;
  row?: Row;
};

function hostBundle(pkg: Partial<PluginPackage>) {
  return pkg.components?.some(({ kind }) => kind === 'bundle-host');
}

export function selectPluginLifecycle(
  catalog: Catalog,
  target: PluginLifecycleTarget
): PluginLifecycle | null {
  const installations = catalog.installations ?? [];
  const installed =
    'catalogId' in target
      ? installations.find(({ installation }) => installation.id === target.catalogId)
      : undefined;
  function matches(offer: BuiltinOffer | PluginPackage) {
    if (!hostBundle(offer) || offer.origin !== 'builtin') return false;
    if ('providerId' in target)
      return offer.declaredConnections?.some(
        (item) => !('providerRef' in item) && item.id === target.providerId
      );
    if (installed) return offer.packageKey === installed.revision.packageKey;
    return (
      [offer.packageKey, 'key' in offer ? offer.key : offer.builtin, offer.hostKey].includes(
        target.catalogId
      ) || offer.features?.some(({ key }) => key === target.catalogId)
    );
  }
  const offers = catalog.offers.filter(matches);
  // Unsupported hosts retain the installed package for management but withdraw the install offer.
  const retained = catalog.packages.filter(
    (pkg) =>
      pkg.hostRequirement &&
      !offers.some((offer) => offer.packageKey === pkg.packageKey) &&
      matches(pkg)
  );
  if (offers.length + retained.length !== 1) return null;
  const offline = retained[0];
  const offer = offers[0] ?? offline;
  if (!offer) return null;
  const { packageKey, digest } = offer;
  const key = offers[0]?.key ?? '';
  const version = offers[0]?.version ?? offline?.originalVersion;
  const rows = installations.filter(({ revision }) => revision.packageKey === packageKey);
  const [row] = rows;
  const snapshot = {
    title: localText(offer.name, i18n.language || 'zh-CN') || packageKey,
    packageKey,
    key,
    digest,
    target,
    ...(version && { version }),
    ...(row && { row }),
    ...(row?.revision.originalVersion && { installedVersion: row.revision.originalVersion })
  };
  const unavailable = (reason: string): PluginLifecycle => ({
    ...snapshot,
    kind: 'unavailable',
    reason: standardPluginFailure(reason)
  });
  if (
    offer.hostRequirement ||
    offer.runtimeControl ||
    offer.platformState ||
    row?.revision.hostRequirement
  )
    return unavailable('host_unavailable');
  if (!catalog.installations || rows.length > 1 || !key || !/^sha256:[a-f0-9]{64}$/.test(digest))
    return unavailable('package_changed');
  if (!row) return { ...snapshot, kind: 'install' };
  const { installation, revision, control } = row;
  if (installation.scopeKind !== 'user' || installation.revokedAt)
    return unavailable('permission_denied');
  const pkg = catalog.packages.find(({ packageId }) => packageId === installation.packageId);
  if (
    !hostBundle(revision) ||
    installation.packageId !== revision.packageId ||
    (pkg &&
      (pkg.origin !== 'builtin' || pkg.digest !== revision.digest || pkg.packageKey !== packageKey))
  )
    return unavailable('package_changed');
  if (control?.phase !== 'idle' || !canTogglePlugin(row) || installation.lastError)
    return unavailable(installation.lastError || control?.phase || 'operation_pending');
  if (revision.digest !== digest) return { ...snapshot, kind: 'upgrade' };
  if (installation.observedState === 'installed_disabled') return { ...snapshot, kind: 'enable' };
  if (installation.observedState !== 'active' || row.codeApproved === false)
    return unavailable('activation_failed');
  return { ...snapshot, kind: 'ready' };
}

export async function readPluginLifecycle(target: PluginLifecycleTarget, signal?: AbortSignal) {
  signal?.throwIfAborted();
  const catalog = await loadStandardPluginPackages(true, signal);
  signal?.throwIfAborted();
  return selectPluginLifecycle(catalog, target);
}

function changed(): never {
  throw new ApiError(409, 'Installation changed during setup', { error: { code: 'cas_conflict' } });
}

export async function applyPluginLifecycle(
  client: QueryClient,
  reviewed: PluginLifecycle,
  signal?: AbortSignal
): Promise<PluginLifecycle> {
  const reload = async () => {
    const latest = await readPluginLifecycle(reviewed.target, signal);
    if (
      !latest ||
      latest.packageKey !== reviewed.packageKey ||
      latest.key !== reviewed.key ||
      latest.digest !== reviewed.digest
    )
      changed();
    return latest;
  };
  const current = await reload();
  const { row, key, digest } = current;
  if (
    current.kind !== reviewed.kind ||
    row?.installation.id !== reviewed.row?.installation.id ||
    row?.installation.controlVersion !== reviewed.row?.installation.controlVersion ||
    row?.installation.packageId !== reviewed.row?.installation.packageId ||
    row?.revision.digest !== reviewed.row?.revision.digest
  )
    changed();
  if (current.kind === 'unavailable' || current.kind === 'ready') return current;
  try {
    signal?.throwIfAborted();
    let selected = current;
    if (current.kind !== 'enable') {
      const updated = row
        ? await replacePluginInstallation(row, { key, digest }, signal)
        : await apiCommand<Row['installation']>(
            '/api/v1/standard-plugins/builtins/' + encodeURIComponent(key) + '/install',
            { idempotencyKey: createClientIdempotencyKey('plugin-install'), targetDigest: digest }
          );
      // User approval is bound to the reviewed release and the exact receipt of this operation.
      selected = await reload();
      if (
        (row &&
          (updated.id !== row.installation.id ||
            updated.controlVersion <= row.installation.controlVersion)) ||
        selected.row?.installation.id !== updated.id ||
        selected.row.installation.packageId !== updated.packageId ||
        selected.row.installation.controlVersion !== updated.controlVersion ||
        selected.row.revision.digest !== digest
      )
        changed();
      if (selected.kind === 'unavailable') return selected;
      if (updated.lastError) changed();
      if (row && updated.observedState === 'active' && selected.kind === 'ready') return selected;
      if (updated.observedState !== 'installed_disabled' || selected.kind !== 'enable') changed();
    }
    if (!selected.row) changed();
    signal?.throwIfAborted();
    await setPluginEnabled(selected.row, true);
    const result = await reload();
    if (
      result.row?.installation.id !== selected.row.installation.id ||
      result.row.installation.packageId !== selected.row.installation.packageId
    )
      changed();
    return result;
  } finally {
    await refreshPluginInstallations(client, ['standard-plugin-management']);
  }
}
