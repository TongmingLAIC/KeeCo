import { contributionEntries, uniqueEntries } from '@keeco/shared/pluginUI/discovery';
import type { ScopedPluginOffer } from '@keeco/shared/auth/useManagementScopes';

type ConsoleMount = Pick<
  ScopedPluginOffer,
  'installationScope' | 'key' | 'name' | 'summary' | 'packageKey'
> & {
  icon: string;
  paths: readonly string[];
};
export const consoleMounts = contributionEntries<ConsoleMount>(
  'console.mount',
  import.meta.glob(
    '../../../../packages/plugins/src/modules/**/client/contributions/console.mount.ts',
    { eager: true, import: 'default' }
  )
).map(({ owner, value }) => {
  if (
    value.key !== owner ||
    value.packageKey !== '@keeco/plugins/' + owner ||
    !value.paths.length ||
    value.paths.some((path) => !/^\/[a-z][a-z0-9-]*$/.test(path))
  )
    throw new Error('Invalid console mount: ' + owner);
  return value;
});
uniqueEntries(
  'console.mount',
  consoleMounts.flatMap((mount) => mount.paths.map((path) => [path, mount] as const))
);
