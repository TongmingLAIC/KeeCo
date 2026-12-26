import { discoverContributions } from './discovery';
import type { PluginPageRoute, RouteLoader } from './routes';

const pages = discoverContributions<PluginPageRoute[]>(
  'route.pages',
  import.meta.glob(
    '../../../../packages/plugins/src/modules/**/client/contributions/route.pages.ts',
    { eager: true, import: 'default' }
  )
).flat();

/** The lazy page loader a shipped plugin route declares for an exact path. */
export function pluginPageLoader(path: string): RouteLoader | undefined {
  for (const page of pages) {
    if (!('load' in page)) continue;
    const paths = typeof page.path === 'string' ? [page.path] : page.path;
    if (paths.includes(path)) return page.load;
  }
  return undefined;
}
