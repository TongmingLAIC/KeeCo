import { apiCommand } from '@keeco/shared/api/client';
import { createClientIdempotencyKey } from '@keeco/shared/api/idempotency';
import { installedSkillCatalogKey } from '@keeco/shared/api/installedSkillCatalog';
import type { QueryClient, QueryKey } from '@tanstack/react-query';
import { queryKeys } from '../../shared/hooks/queryKeys';
import { refreshUIPlugins } from '../plugins/uiPluginRefresh';
import type { PluginInstallControl } from './pluginEnablement';

export function installPersonalPlugin(
  packageId: string,
  idempotencyKey = createClientIdempotencyKey('plugin-install')
) {
  return apiCommand('/api/v1/standard-plugins/installations', {
    packageId,
    idempotencyKey,
    scopeKind: 'user'
  });
}

export function removablePlugin(row: PluginInstallControl) {
  return !row.revision.components?.some((component) => component.kind === 'session-command');
}

export function revokePluginInstallation(row: PluginInstallControl) {
  return apiCommand(`/api/v1/standard-plugins/installations/${row.installation.id}/revoke`, {
    expectedControlVersion: row.installation.controlVersion
  });
}

export async function refreshPluginInstallations(
  client: QueryClient,
  key: QueryKey,
  refreshKeys: readonly QueryKey[] = []
) {
  await client.invalidateQueries({ queryKey: key });
  await client.invalidateQueries({ queryKey: queryKeys.sessionPluginCatalog.current });
  await client.invalidateQueries({ queryKey: ['custom-mcp-connectors'] });
  await client.invalidateQueries({ queryKey: ['standard-plugin-mcp-access'] });
  await client.invalidateQueries({ queryKey: ['mcp-registry'] });
  for (const queryKey of refreshKeys) await client.invalidateQueries({ queryKey });
  await client.invalidateQueries({ queryKey: ['plugin-mcp-sharing'] });
  await refreshUIPlugins(client);
  await client.invalidateQueries({ queryKey: ['plugin-installations'] });
  await client.invalidateQueries({ queryKey: installedSkillCatalogKey });
  await client.invalidateQueries({ queryKey: ['linkee-community'] });
}
