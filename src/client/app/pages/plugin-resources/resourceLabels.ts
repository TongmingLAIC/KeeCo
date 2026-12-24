import { discoverContributions } from '@keeco/shared/pluginUI/discovery';
import type { ResourceLabels } from '@keeco/shared/pluginUI/resourceInstallation';
import type { AppStoreManifest } from '@keeco/contracts';
import { interfaceCopy } from '@keeco/shared/interfaceCopy';

const providers = discoverContributions<ResourceLabels>(
  'resource.labels',
  import.meta.glob(
    '../../../../../packages/plugins/src/modules/**/client/contributions/resource.labels.ts',
    { eager: true, import: 'default' }
  )
);

export function resourceConfigurationLabel(
  field: NonNullable<AppStoreManifest['configuration']>[number]
) {
  if (field.kind === 'secret-reference' && field.key === 'credential')
    return interfaceCopy('外部授权');
  if (field.kind === 'secret-reference' && field.key === 'applicationCredential')
    return interfaceCopy('应用身份授权');
  for (const provider of providers) {
    const label = provider.configuration?.(field);
    if (label) return interfaceCopy(label);
  }
  return field.key;
}

export function resourceSettingLabel(manifest: AppStoreManifest, key: string) {
  const field = manifest.configuration?.find((entry) => entry.key === key);
  return field ? resourceConfigurationLabel(field) : key;
}

export function resourcePermissionLabel(permission: string) {
  for (const provider of providers) {
    const label = provider.permission?.(permission);
    if (label) return interfaceCopy(label);
  }
  return permission;
}
