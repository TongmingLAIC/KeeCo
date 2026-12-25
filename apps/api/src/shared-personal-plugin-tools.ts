import entries, {
  type PersonalSharedPlugin,
  type PersonalSharedServices
} from '@keeco/plugins/composition/bindings/personal.shared';
import type { SharedPlugin } from './plugin-mcp-sharing.js';
import type { LocalPluginAuthority } from './local-plugin-authority.js';

export function sharedPersonalPluginTools(
  services: PersonalSharedServices,
  authorityFor: (domain: string) => LocalPluginAuthority
): SharedPlugin[] {
  const providers: readonly PersonalSharedPlugin[] = entries;
  const keys = new Set<string>();
  return providers.flatMap(({ domain, tools }) => {
    const offered = tools(services);
    if (!offered.length) return [];
    const authority = authorityFor(domain);
    const key = authority.packageKey;
    if (keys.has(key)) throw Error('Duplicate shared plugin: ' + key);
    keys.add(key);
    return [{ key, authority, tools: offered }];
  });
}
