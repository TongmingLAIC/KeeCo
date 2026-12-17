import { apiCommand } from '@keeco/shared/api/client';
import { createClientIdempotencyKey } from '@keeco/shared/api/idempotency';
import { installedSkillCatalogKey } from '@keeco/shared/api/installedSkillCatalog';
import type { QueryClient, QueryKey } from '@tanstack/react-query';
import { refreshUIPlugins } from '../plugins/uiPluginRefresh';
import type { PluginInstallControl } from './pluginEnablement';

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

export async function refreshPluginInstallations(
  client: QueryClient,
  key: QueryKey,
  refreshKeys: readonly QueryKey[] = []
) {
  if (key[0] !== 'plugin-installations') await client.invalidateQueries({ queryKey: key });
  await client.invalidateQueries({ queryKey: ['custom-mcp-connectors'] });
  await client.invalidateQueries({ queryKey: ['standard-plugin-mcp-access'] });
  await client.invalidateQueries({ queryKey: ['mcp-registry'] });
  for (const queryKey of refreshKeys) await client.invalidateQueries({ queryKey });
  await client.invalidateQueries({ queryKey: ['plugin-mcp-sharing'] });
  await refreshUIPlugins(client);
  await client.invalidateQueries({ queryKey: installedSkillCatalogKey });
  await client.invalidateQueries({ queryKey: ['linkee-community'] });
}
