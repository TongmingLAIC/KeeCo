import {
  composeContributionHooks,
  contributionEntries,
  uniqueEntries
} from '@keeco/shared/pluginUI/discovery';
import type { ApplicationStartup } from '@keeco/shared/pluginUI/applicationStartup';

const entries = contributionEntries<ApplicationStartup>(
  'application.startup',
  import.meta.glob(
    '../../../../packages/plugins/src/modules/**/client/contributions/application.startup.ts',
    { eager: true, import: 'default' }
  )
);
export const useApplicationStartup = composeContributionHooks<void, void>(
  entries.flatMap(({ value }) => value.useStartup ?? [])
);
const links = uniqueEntries(
  'application.startup.localLink',
  entries.flatMap(({ value: { localLink } }) =>
    localLink ? [[localLink.protocol, localLink] as const] : []
  )
);

export function readLocalLink(path: string) {
  const separator = path.indexOf('://');
  if (separator < 1) return;
  const link = links.get(path.slice(0, separator));
  if (!link) return;
  const target = link.read(path);
  if (target) return { View: link.View, target };
}

export function ApplicationStartupViews() {
  return entries.map(({ owner, value: { View } }) => (View ? <View key={owner} /> : null));
}
