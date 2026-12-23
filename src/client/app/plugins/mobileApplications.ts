import type { MobilePluginLaunch } from '@keeco/shared/applications/catalog';
import { discoverContributions, uniqueEntries } from '@keeco/shared/pluginUI/discovery';

const launches = discoverContributions<MobilePluginLaunch>(
  'mobile.launch',
  import.meta.glob(
    '../../../../packages/plugins/src/modules/**/client/contributions/mobile.launch.ts',
    { eager: true, import: 'default' }
  )
);
const applications = uniqueEntries(
  'mobile.launch',
  launches.map((launch) => [launch.hostKey, launch] as const)
);

export function mobilePluginApplication(
  host: string | undefined,
  unavailable: readonly string[] = []
) {
  const launch = host && applications.get(host);
  if (!launch || (launch.requires && unavailable.includes(launch.requires))) return;
  return launch.application;
}
