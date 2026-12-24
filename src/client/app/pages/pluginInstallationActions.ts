import { apiCommand } from '@keeco/shared/api/client';
import { ApiError } from '@keeco/shared/api/errors';
import type { ManagedPluginSnapshot } from '@keeco/shared/pluginUI/catalogManagement';
import { withPluginDeactivation } from '@keeco/shared/pluginUI/deactivation';
import { createClientIdempotencyKey } from '@keeco/shared/api/idempotency';
import { installedSkillCatalogKey } from '@keeco/shared/api/installedSkillCatalog';
import type { QueryClient, QueryKey } from '@tanstack/react-query';
import { refreshUIPlugins } from '../plugins/uiPluginRefresh';
import {
  loadStandardInstall,
  pluginInstallActive,
  setPluginEnabled,
  type PluginInstallControl
} from './pluginEnablement';

type ImportedPlugin = { packageId: string; components?: readonly { kind: string }[] };

export const modelServiceInstallNotice = '模型服务将安装到当前组织，审核启用后供组织成员使用。';

export function isModelServicePackage(revision: ImportedPlugin) {
  return revision.components?.some(({ kind }) => kind === 'model-service');
}

export function installImportedPlugin(
  revision: ImportedPlugin,
  idempotencyKey = createClientIdempotencyKey('plugin-install')
) {
  return apiCommand('/api/v1/standard-plugins/installations', {
    packageId: revision.packageId,
    idempotencyKey,
    scopeKind: isModelServicePackage(revision) ? 'tenant' : 'user'
  });
}

export function removablePlugin(row: PluginInstallControl) {
  return !row.revision.components?.some((component) => component.kind === 'session-command');
}

export function revokePluginInstallation(row: PluginInstallControl, removeLocalFiles = false) {
  return apiCommand(`/api/v1/standard-plugins/installations/${row.installation.id}/revoke`, {
    expectedControlVersion: row.installation.controlVersion,
    ...(removeLocalFiles ? { removeLocalFiles: true } : {})
  });
}

type UpgradeTarget =
  { key: string; digest: string } | { packageId: string; digest?: string | undefined };

export async function replacePluginInstallation(
  row: ManagedPluginSnapshot,
  target: UpgradeTarget,
  signal?: AbortSignal
) {
  const { id, controlVersion, observedState } = row.installation;
  const active = pluginInstallActive(observedState);
  const { packageKey } = row.revision;
  const upgrade = () => {
    signal?.throwIfAborted();
    return 'key' in target
      ? apiCommand<ManagedPluginSnapshot['installation']>(
          `/api/v1/standard-plugins/builtins/${encodeURIComponent(target.key)}/install`,
          {
            upgrade: {
              installationId: id,
              expectedControlVersion: controlVersion,
              targetDigest: target.digest,
              ...(active && { replaceActive: true })
            }
          }
        )
      : apiCommand<ManagedPluginSnapshot['installation']>(
          `/api/v1/standard-plugins/installations/${id}/upgrade`,
          { expectedControlVersion: controlVersion, targetPackageId: target.packageId }
        );
  };
  return active ? withPluginDeactivation({ installationId: id, packageKey }, upgrade) : upgrade();
}

export async function upgradePluginInstallation(row: ManagedPluginSnapshot, target: UpgradeTarget) {
  const { id, controlVersion, observedState } = row.installation;
  const { packageKey } = row.revision;
  const updated = await replacePluginInstallation(row, target);
  if (!pluginInstallActive(observedState)) return;
  if (updated.observedState !== 'installed_disabled' || updated.lastError) return;

  // Approval applies only to the exact release and installation returned by this upgrade.
  const current = await loadStandardInstall(id);
  if (
    !target.digest ||
    updated.id !== id ||
    updated.controlVersion <= controlVersion ||
    ('packageId' in target && updated.packageId !== target.packageId) ||
    current?.revision.packageKey !== packageKey ||
    current.revision.digest !== target.digest ||
    current.installation.packageId !== updated.packageId ||
    current.installation.controlVersion !== updated.controlVersion ||
    current.installation.observedState !== 'installed_disabled' ||
    current.control?.phase !== 'idle'
  )
    throw new ApiError(409, 'Installation changed during upgrade', {
      error: { code: 'cas_conflict' }
    });
  await setPluginEnabled(current, true);
}

export async function refreshPluginInstallations(
  client: QueryClient,
  key: QueryKey,
  refreshKeys: readonly QueryKey[] = []
) {
  const keys = [
    key,
    ['custom-mcp-connectors'],
    ['standard-plugin-mcp-access'],
    ['mcp-registry'],
    ...refreshKeys,
    ['plugin-mcp-sharing'],
    installedSkillCatalogKey,
    ['linkee-community']
  ];
  await Promise.all([
    refreshUIPlugins(client),
    ...keys
      .filter((queryKey) => queryKey[0] !== 'plugin-installations')
      .map((queryKey) => client.invalidateQueries({ queryKey }))
  ]);
}
