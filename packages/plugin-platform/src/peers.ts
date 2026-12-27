import { satisfies, validRange, valid } from 'semver';
import { PluginPlatformError } from './types.js';
import type { PluginPackageRecord } from './types.js';

/** Validate package.json-style peer ranges against this process before install or activation. */
export function assertCompatiblePeers(
  pkg: PluginPackageRecord,
  hostVersions: Readonly<Record<string, string>>
): void {
  const declared = pkg.manifest['peerDependencies'];
  if (declared === undefined) return;
  if (!declared || typeof declared !== 'object' || Array.isArray(declared))
    throw new PluginPlatformError('plugin_peer_conflict', 'peerDependencies 必须是对象。');
  const optional = pkg.manifest['peerDependenciesMeta'];
  if (
    optional !== undefined &&
    (!optional || typeof optional !== 'object' || Array.isArray(optional))
  )
    throw new PluginPlatformError('plugin_peer_conflict', 'peerDependenciesMeta 必须是对象。');
  for (const [name, range] of Object.entries(declared)) {
    if (typeof range !== 'string' || !validRange(range))
      throw new PluginPlatformError('plugin_peer_conflict', `${name} 的版本范围无效。`);
    const host = hostVersions[name];
    const metadata = (optional as Record<string, unknown> | undefined)?.[name];
    const isOptional =
      metadata !== null &&
      typeof metadata === 'object' &&
      (metadata as Record<string, unknown>)['optional'] === true;
    if (host === undefined && isOptional) continue;
    if (!host || !valid(host) || !satisfies(host, range))
      throw new PluginPlatformError(
        'plugin_peer_conflict',
        `插件包 ${pkg.sourceNamespace}/${pkg.packageKey}@${pkg.version} 需要 ${name}@${range}，当前宿主为 ${host ?? '（缺失）'}。`
      );
  }
}
